/**
 * Lua scripts. Redis executes each script atomically (single-threaded), which gives us the
 * same "check and write are one step" guarantee as the Postgres conditional UPDATE.
 *
 * Seat cell value in the per-show hash:  "H|<holdId>|<expiresAtMs>"  or  "B|<bookingId>".
 * An absent field means AVAILABLE. A HELD cell whose expiry <= now is treated as free (lazy
 * expiry), exactly like the SQL predicate.
 *
 * Time is passed in (ARGV) instead of calling TIME so tests can use a manual clock.
 * Every key a script touches is declared in KEYS (required for Redis Cluster; to run on a
 * cluster, also hash-tag keys by show id and route hold/booking ids to their show's slot).
 */

/** KEYS: inv, seats, hold, expiryZ  ARGV: now, expiresAt, holdId, userId, showId, seatIds... */
export const HOLD = `
local now = tonumber(ARGV[1])
if redis.call('EXISTS', KEYS[2]) == 0 then return {'NOT_FOUND'} end
for i = 6, #ARGV do
  if redis.call('SISMEMBER', KEYS[2], ARGV[i]) == 0 then return {'INVALID', ARGV[i]} end
end
for i = 6, #ARGV do
  local v = redis.call('HGET', KEYS[1], ARGV[i])
  if v then
    if string.sub(v, 1, 1) == 'B' then return {'CONFLICT', ARGV[i]} end
    local exp = string.match(v, '^H|[^|]*|(%d+)$')
    if tonumber(exp) > now then return {'CONFLICT', ARGV[i]} end
  end
end
local seats = {}
for i = 6, #ARGV do
  redis.call('HSET', KEYS[1], ARGV[i], 'H|' .. ARGV[3] .. '|' .. ARGV[2])
  seats[#seats + 1] = ARGV[i]
end
redis.call('HSET', KEYS[3], 'show', ARGV[5], 'user', ARGV[4], 'status', 'ACTIVE',
  'expiresAt', ARGV[2], 'seats', table.concat(seats, ','))
redis.call('ZADD', KEYS[4], ARGV[2], ARGV[3])
return {'OK'}
`;

/** KEYS: hold, inv, expiryZ  ARGV: now, userId, graceMs, holdId */
export const BEGIN_PAYMENT = `
local h = redis.call('HGETALL', KEYS[1])
if #h == 0 then return {'NOT_FOUND'} end
local hold = {}
for i = 1, #h, 2 do hold[h[i]] = h[i + 1] end
if hold.user ~= ARGV[2] then return {'FORBIDDEN'} end
local now = tonumber(ARGV[1])
if hold.status == 'ACTIVE' and tonumber(hold.expiresAt) <= now then
  redis.call('HSET', KEYS[1], 'status', 'EXPIRED')
  return {'EXPIRED', 'EXPIRED'}
end
if hold.status ~= 'ACTIVE' and hold.status ~= 'PAYING' then return {'EXPIRED', hold.status} end
local ne = string.format('%d', math.max(tonumber(hold.expiresAt), now + tonumber(ARGV[3])))
for seat in string.gmatch(hold.seats, '[^,]+') do
  redis.call('HSET', KEYS[2], seat, 'H|' .. ARGV[4] .. '|' .. ne)
end
redis.call('HSET', KEYS[1], 'status', 'PAYING', 'expiresAt', ne)
redis.call('ZADD', KEYS[3], ne, ARGV[4])
return {'OK', hold.show, hold.user, hold.seats, ne}
`;

/** KEYS: hold, inv, booking, expiryZ, idem  ARGV: holdId, bookingId, bookingJson */
export const CONFIRM = `
local h = redis.call('HGETALL', KEYS[1])
if #h == 0 then return {'NOT_FOUND'} end
local hold = {}
for i = 1, #h, 2 do hold[h[i]] = h[i + 1] end
if hold.status == 'CONFIRMED' then return {'EXISTING', hold.booking} end
if hold.status ~= 'PAYING' then return {'CONFLICT'} end
if not redis.call('SET', KEYS[5], ARGV[2], 'NX') then return {'IDEM_CONFLICT'} end
for seat in string.gmatch(hold.seats, '[^,]+') do
  redis.call('HSET', KEYS[2], seat, 'B|' .. ARGV[2])
end
redis.call('HSET', KEYS[3], 'json', ARGV[3], 'status', 'CONFIRMED')
redis.call('HSET', KEYS[1], 'status', 'CONFIRMED', 'booking', ARGV[2])
redis.call('ZREM', KEYS[4], ARGV[1])
return {'OK'}
`;

/** KEYS: hold, inv, expiryZ  ARGV: holdId, userId ('' = do not check ownership). Returns -1 if not the owner. */
export const RELEASE = `
if ARGV[2] ~= '' then
  local owner = redis.call('HGET', KEYS[1], 'user')
  if owner and owner ~= ARGV[2] then return -1 end
end
local status = redis.call('HGET', KEYS[1], 'status')
if status ~= 'ACTIVE' and status ~= 'PAYING' then return 0 end
local seats = redis.call('HGET', KEYS[1], 'seats')
for seat in string.gmatch(seats, '[^,]+') do
  local v = redis.call('HGET', KEYS[2], seat)
  if v and string.find(v, 'H|' .. ARGV[1] .. '|', 1, true) == 1 then redis.call('HDEL', KEYS[2], seat) end
end
redis.call('HSET', KEYS[1], 'status', 'RELEASED')
redis.call('ZREM', KEYS[3], ARGV[1])
return 1
`;

/** KEYS: booking, inv  ARGV: bookingId, seatIds(comma separated) */
export const CANCEL = `
local status = redis.call('HGET', KEYS[1], 'status')
if not status then return {'NOT_FOUND'} end
if status == 'CANCELLED' then return {'SAME'} end
for seat in string.gmatch(ARGV[2], '[^,]+') do
  if redis.call('HGET', KEYS[2], seat) == 'B|' .. ARGV[1] then redis.call('HDEL', KEYS[2], seat) end
end
redis.call('HSET', KEYS[1], 'status', 'CANCELLED')
return {'CHANGED'}
`;

/** KEYS: hold, inv, expiryZ  ARGV: now, holdId. Returns 1 if this call expired the hold. */
export const EXPIRE = `
local status = redis.call('HGET', KEYS[1], 'status')
local exp = redis.call('HGET', KEYS[1], 'expiresAt')
if status ~= 'ACTIVE' or tonumber(exp) > tonumber(ARGV[1]) then return 0 end
for seat in string.gmatch(redis.call('HGET', KEYS[1], 'seats'), '[^,]+') do
  local v = redis.call('HGET', KEYS[2], seat)
  if v and string.find(v, 'H|' .. ARGV[2] .. '|', 1, true) == 1 then redis.call('HDEL', KEYS[2], seat) end
end
redis.call('HSET', KEYS[1], 'status', 'EXPIRED')
redis.call('ZREM', KEYS[3], ARGV[2])
return 1
`;
