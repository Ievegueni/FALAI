import { describe, it, expect } from "vitest";
import { effectivePrice, computeCallCost, computeReservation, isInternalNumber } from "./billing.service.js";

const plan = { billingMode: "PER_MINUTE" as const, pricePerMinuteCents: 5000, pricePerCallCents: 3000 };

describe("effectivePrice", () => {
  it("sem excepções usa o plano", () => {
    expect(effectivePrice({ billingModeOverride: null, pricePerMinuteOverrideCents: null, plan }))
      .toEqual({ billingMode: "PER_MINUTE", pricePerMinuteCents: 5000, pricePerCallCents: 3000 });
  });

  it("o preço por minuto do cliente substitui o do plano", () => {
    const p = effectivePrice({ billingModeOverride: null, pricePerMinuteOverrideCents: 3500, plan });
    expect(p.pricePerMinuteCents).toBe(3500);
    expect(computeCallCost(61, p)).toBe(7000); // 2 minutos a 35 Kz
    expect(computeReservation(300, p)).toBe(17500);
  });

  it("vale também ao segundo, com o modo do cliente", () => {
    const p = effectivePrice({ billingModeOverride: "PER_SECOND", pricePerMinuteOverrideCents: 6000, plan });
    expect(p.billingMode).toBe("PER_SECOND");
    expect(computeCallCost(30, p)).toBe(3000);
  });

  it("0 é um preço válido (chamadas grátis), não cai para o plano", () => {
    const p = effectivePrice({ billingModeOverride: null, pricePerMinuteOverrideCents: 0, plan });
    expect(p.pricePerMinuteCents).toBe(0);
    expect(computeCallCost(120, p)).toBe(0);
  });

  it("não mexe no preço por chamada", () => {
    const p = effectivePrice({ billingModeOverride: "PER_CALL", pricePerMinuteOverrideCents: 3500, plan });
    expect(computeCallCost(90, p)).toBe(3000);
  });
});

describe("isInternalNumber", () => {
  it("extensões da central do cliente são internas", () => {
    for (const n of ["2009", "1000", "600", "+2009", "123456"]) expect(isInternalNumber(n)).toBe(true);
  });

  it("números públicos e DIDs não são internos", () => {
    for (const n of ["924437757", "244924437757", "+244924437757", "878012182015", "226777001", "1234567"]) {
      expect(isInternalNumber(n)).toBe(false);
    }
  });

  it("vazio, anónimo ou texto não conta como interno", () => {
    for (const n of [null, undefined, "", "anonymous", "20a9"]) expect(isInternalNumber(n)).toBe(false);
  });
});
