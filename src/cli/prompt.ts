/** Yes/no confirmation on stdin. Non-interactive stdin declines rather than hanging. */
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";

export async function confirm(question: string): Promise<boolean> {
  if (!stdin.isTTY) return false;
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(`${question} [y/N] `)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}
