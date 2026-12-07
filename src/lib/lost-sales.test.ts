import { afterEach, describe, expect, it, vi } from "vitest";
import { logLostSalesFlag, lostSalesEnabled } from "./lost-sales";
import { register } from "@/instrumentation";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lostSalesEnabled", () => {
  it("só liga com o valor exato true", () => {
    vi.stubEnv("LOST_SALES_ENABLED", "true");
    expect(lostSalesEnabled()).toBe(true);
    for (const value of ["", "false", "1", "TRUE", "yes", " true"]) {
      vi.stubEnv("LOST_SALES_ENABLED", value);
      expect(lostSalesEnabled()).toBe(false);
    }
    vi.stubEnv("LOST_SALES_ENABLED", undefined);
    expect(lostSalesEnabled()).toBe(false);
  });
});

describe("log da flag no boot", () => {
  it("diz se a venda perdida está ligada ou desligada", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubEnv("LOST_SALES_ENABLED", "true");
    logLostSalesFlag();
    vi.stubEnv("LOST_SALES_ENABLED", "false");
    logLostSalesFlag();
    expect(info.mock.calls).toEqual([["[venda-perdida] LOST_SALES_ENABLED: ligada"], ["[venda-perdida] LOST_SALES_ENABLED: desligada"]]);
  });

  it("register loga a flag no runtime node e não loga no edge", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(info).not.toHaveBeenCalled();
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("avisa quando o valor não é reconhecido, sem repetir o valor", () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const value of ["true", "false", ""]) {
      vi.stubEnv("LOST_SALES_ENABLED", value);
      logLostSalesFlag();
    }
    vi.stubEnv("LOST_SALES_ENABLED", undefined);
    logLostSalesFlag();
    expect(warn).not.toHaveBeenCalled();
    vi.stubEnv("LOST_SALES_ENABLED", "true\n");
    logLostSalesFlag();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain("true\n");
  });

  it("falha no log não derruba o boot", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("stdout fechado");
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await expect(register()).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(1);
  });
});
