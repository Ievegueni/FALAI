import { describe, it, expect, vi, beforeEach } from "vitest";

const findFirst = vi.fn();
vi.mock("@falai/db", () => ({ prisma: { accessProfile: { findFirst } } }));

const { defaultAccessProfileId } = await import("./accessProfiles.js");

describe("defaultAccessProfileId", () => {
  beforeEach(() => findFirst.mockReset());

  it("agente recebe o perfil \"Agente\" do cliente", async () => {
    findFirst.mockResolvedValue({ id: "perfil1" });
    expect(await defaultAccessProfileId("t1", "MEMBER")).toBe("perfil1");
    expect(findFirst).toHaveBeenCalledWith({
      where: { tenantId: "t1", name: { equals: "Agente", mode: "insensitive" } },
      select: { id: true },
    });
  });

  it("sem perfil \"Agente\" no cliente fica sem perfil", async () => {
    findFirst.mockResolvedValue(null);
    expect(await defaultAccessProfileId("t1", "MEMBER")).toBeNull();
  });

  it("outros papéis não recebem perfil automático", async () => {
    for (const role of ["OWNER", "ADMIN", "MANAGER", "SUPERVISOR", "VIEWER", "AUDITOR"]) {
      expect(await defaultAccessProfileId("t1", role)).toBeNull();
    }
    expect(findFirst).not.toHaveBeenCalled();
  });
});
