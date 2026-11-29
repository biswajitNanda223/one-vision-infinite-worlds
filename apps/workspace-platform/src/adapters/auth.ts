import { AppError } from "@ovw/common";
import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";
import type { Principal, Role } from "../domain/types.ts";
import type { TokenVerifier } from "../ports.ts";

export interface OidcOptions {
  issuer: string;
  audience: string;
  /** Defaults to `<issuer>/.well-known/jwks.json`; most providers publish it via discovery. */
  jwksUri?: string;
  groupsClaim?: string;
  adminGroups?: string[];
  developerGroups?: string[];
  /** Test seam: supply keys directly instead of fetching a JWKS. */
  keys?: JWTVerifyGetKey;
}

/**
 * Verifies OIDC access/ID tokens: signature (via the issuer's rotating JWKS), `iss`, `aud` and
 * expiry. Roles are derived from GROUP claims, never from anything the client sends.
 * Every authenticated user is at least a `viewer`; a viewer with no grants can retrieve nothing.
 */
export class OidcTokenVerifier implements TokenVerifier {
  private readonly o: OidcOptions;
  private readonly keys: JWTVerifyGetKey;

  constructor(o: OidcOptions) {
    this.o = o;
    this.keys =
      o.keys ??
      createRemoteJWKSet(
        new URL(o.jwksUri ?? `${o.issuer.replace(/\/$/, "")}/.well-known/jwks.json`),
      );
  }

  async verify(token: string): Promise<Principal> {
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        issuer: this.o.issuer,
        audience: this.o.audience,
        algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
      });
      const raw = payload[this.o.groupsClaim ?? "groups"];
      const groups = Array.isArray(raw)
        ? raw.filter((g): g is string => typeof g === "string")
        : [];
      const roles: Role[] = ["viewer"];
      if (groups.some((g) => this.o.developerGroups?.includes(g)))
        roles.push("developer");
      if (groups.some((g) => this.o.adminGroups?.includes(g)))
        roles.push("admin", "developer");
      const email =
        typeof payload["email"] === "string"
          ? payload["email"]
          : `${payload.sub}@unknown`;
      return {
        id: String(payload.sub),
        email,
        name: typeof payload["name"] === "string" ? payload["name"] : email,
        roles: [...new Set(roles)],
        groups,
      };
    } catch {
      // One generic message: do not tell an attacker whether the signature, audience or expiry failed.
      throw new AppError("UNAUTHENTICATED", "invalid or expired token");
    }
  }
}

/**
 * Development/test only: `dev:<id>:<email>:<role,role>:<group,group>`. Trivially forgeable, so
 * main.ts refuses to construct it when NODE_ENV=production.
 */
export class DevTokenVerifier implements TokenVerifier {
  async verify(token: string): Promise<Principal> {
    const [kind, id, email, roles, groups] = token.split(":");
    if (kind !== "dev" || !id || !email)
      throw new AppError("UNAUTHENTICATED", "invalid token");
    const valid: Role[] = ["admin", "developer", "viewer"];
    return {
      id,
      email,
      name: email.split("@")[0] ?? id,
      roles: (roles ?? "developer")
        .split(",")
        .filter((r): r is Role => valid.includes(r as Role)),
      groups: (groups ?? "").split(",").filter(Boolean),
    };
  }
}
