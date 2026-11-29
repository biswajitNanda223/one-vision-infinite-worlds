import { AppError, newId } from "@ovw/common";
import type { Money } from "./types.ts";

export interface ChargeRequest {
  amount: Money;
  token: string;
  /** Gateways dedupe on this: retrying the same key never double-charges. */
  idempotencyKey: string;
}

export interface PaymentGateway {
  charge(req: ChargeRequest): Promise<{ paymentRef: string }>;
  refund(paymentRef: string, amount: Money): Promise<void>;
}

/** Deterministic fake: token "tok_decline" is declined, everything else succeeds. */
export class FakePaymentGateway implements PaymentGateway {
  readonly charges: ChargeRequest[] = [];
  readonly refunds: { paymentRef: string; amount: Money }[] = [];
  private readonly byKey = new Map<string, string>();

  async charge(req: ChargeRequest): Promise<{ paymentRef: string }> {
    const prior = this.byKey.get(req.idempotencyKey);
    if (prior) return { paymentRef: prior };
    if (req.token === "tok_decline")
      throw new AppError("PAYMENT_FAILED", "card declined");
    const paymentRef = newId("pay");
    this.byKey.set(req.idempotencyKey, paymentRef);
    this.charges.push(req);
    return { paymentRef };
  }

  async refund(paymentRef: string, amount: Money): Promise<void> {
    this.refunds.push({ paymentRef, amount });
  }
}
