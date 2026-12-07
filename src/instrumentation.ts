import { logLostSalesFlag } from "@/lib/lost-sales";

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    logLostSalesFlag();
  } catch (e) {
    console.error("instrumentation register:", e instanceof Error ? e.message : e);
  }
}
