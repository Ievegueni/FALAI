import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Tipificação nas chamadas de saída marcadas no telefone: a perna da extensão
 * que marcou é criada com o CDR (só se o cliente tem categorias) e, no
 * relatório de atendimento, conta só na tipificação.
 */

const db = {
  extension: { findFirst: vi.fn() },
  call: { findUnique: vi.fn(), create: vi.fn(), findMany: vi.fn() },
  callCategory: { count: vi.fn(), findMany: vi.fn() },
  callLeg: { findMany: vi.fn() },
  tenant: { findUnique: vi.fn() },
  csatResponse: { findMany: vi.fn() },
  tenantUser: { findMany: vi.fn() },
  extensionGroup: { findMany: vi.fn() },
};
vi.mock("@falai/db", () => ({ prisma: db }));
vi.mock("./missedCallSms.service.js", () => ({ notifyMissedCall: vi.fn() }));

const { recordWebphoneCall } = await import("./webphoneCdr.service.js");
const { buildAttendanceReport } = await import("./attendanceReport.service.js");

const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never;
const cdr = { endpoint: "extweb_Ab12", to: "925492769", billsec: 86, disposition: "ANSWER", uniqueid: "1796290795.13297" };

beforeEach(() => {
  vi.clearAllMocks();
  db.extension.findFirst.mockResolvedValue({
    id: "ext_1000",
    number: "1000",
    tenant: {
      id: "t1",
      typingRequired: true,
      typingMaxSecs: 60,
      billingModeOverride: "PER_MINUTE",
      pricePerMinuteOverrideCents: 0,
      plan: { billingMode: "PER_MINUTE", pricePerMinuteCents: 0, pricePerCallCents: 0 },
    },
  });
  db.call.findUnique.mockResolvedValue(null);
  db.call.create.mockResolvedValue({ id: "c1" });
});

describe("CDR de saída do telefone", () => {
  it("atendida, com categorias: cria a perna ANSWERED com prazo de tipificação", async () => {
    db.callCategory.count.mockResolvedValue(3);
    await recordWebphoneCall(cdr, {} as never, log);
    const data = db.call.create.mock.calls[0]![0].data;
    expect(data.answeredAt).toEqual(data.startedAt);
    const leg = data.legs.create;
    expect(leg).toMatchObject({ tenantId: "t1", extensionId: "ext_1000", extensionNumber: "1000", outcome: "ANSWERED" });
    expect(leg.wrapUpEndsAt.getTime() - leg.endedAt.getTime()).toBe(60_000);
  });

  it("sem categorias activas: não cria perna", async () => {
    db.callCategory.count.mockResolvedValue(0);
    await recordWebphoneCall(cdr, {} as never, log);
    expect(db.call.create.mock.calls[0]![0].data.legs).toBeUndefined();
  });

  it("não atendida: sem perna nem answeredAt", async () => {
    db.callCategory.count.mockResolvedValue(3);
    await recordWebphoneCall({ ...cdr, billsec: 0, disposition: "NOANSWER" }, {} as never, log);
    const data = db.call.create.mock.calls[0]![0].data;
    expect(data.legs).toBeUndefined();
    expect(data.answeredAt).toBeNull();
  });
});

describe("relatório de atendimento com pernas de saída", () => {
  it("a saída conta na tipificação mas não nos números do atendimento", async () => {
    const t = new Date("2026-12-03T09:00:00Z");
    const legRow = (callId: string, kind: string, category: string) => ({
      callId, extensionId: "ext_1000", extensionNumber: "1000", groupId: null,
      ringStartedAt: t, answeredAt: t, endedAt: new Date(t.getTime() + 60_000), outcome: "ANSWERED",
      rejectNote: null, extension: null, rejectReason: null, call: { queuedAt: kind === "INBOUND" ? t : null, kind },
      categoryId: category, subcategoryId: null, typedAt: t, wrapUpEndsAt: null, category: { name: category }, subcategory: null,
    });
    db.call.findMany.mockResolvedValue([{ id: "in1", queuedAt: t, answeredAt: t, endedAt: new Date(t.getTime() + 60_000), groupId: null }]);
    db.callLeg.findMany.mockResolvedValue([legRow("in1", "INBOUND", "Info"), legRow("out1", "DIRECT", "Venda")]);
    db.callCategory.findMany.mockResolvedValue([]);
    db.tenant.findUnique.mockResolvedValue({ serviceTargets: null });
    db.csatResponse.findMany.mockResolvedValue([]);
    db.tenantUser.findMany.mockResolvedValue([]);
    db.extensionGroup.findMany.mockResolvedValue([]);

    const r = await buildAttendanceReport("t1", { from: new Date("2026-12-03T00:00:00Z"), to: new Date("2026-12-04T00:00:00Z") }, { limited: false });
    expect(r.selection.agents.answered).toBe(1);
    expect(r.byAgent[0]!.answered).toBe(1);
    expect(r.typing.map((x) => x.category).sort()).toEqual(["Info", "Venda"]);
  });
});
