/** Money is integer minor units (paise). Never use floating point for amounts. */
export function formatMoney(minor: number): string {
  const rupees = minor / 100;
  const whole = Number.isInteger(rupees);
  return `₹${rupees.toLocaleString("en-IN", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 })}`;
}
