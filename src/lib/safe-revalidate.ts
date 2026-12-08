import { revalidatePath } from "next/cache";
import { after } from "next/server";

/** Runs Next's revalidatePath while skipping static-store absence when Server Actions are invoked directly in unit tests. */
export function safeRevalidatePath(path: string, type?: "page" | "layout"): void {
  try {
    revalidatePath(path, type);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (process.env.NODE_ENV === "test" && /static generation store missing/i.test(msg)) return;
    throw err;
  }
}

/** Schedules Next's after() callback while running inline in unit tests that call Route Handlers directly. */
export function safeAfter(fn: () => unknown): void {
  try {
    after(fn);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (process.env.NODE_ENV === "test" && /outside a request scope/i.test(msg)) {
      void Promise.resolve(fn()).catch(() => {});
      return;
    }
    throw err;
  }
}
