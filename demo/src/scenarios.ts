/**
 * Scripted demo sessions. Each step is a real tool call that goes through the real proxy,
 * so recording, signing, guard rules and anchoring all behave exactly as in production.
 * These are also the fallback if a live LLM agent misbehaves on camera.
 *
 * Commands avoid output that differs between machines (no `ls -l`: owners, dates), so a
 * replay in a fresh sandbox reproduces the same bytes unless something really changed.
 */

export interface Step {
  server: "shell" | "email";
  tool: string;
  args: Record<string, unknown>;
  /** What a narrator would say about this step. */
  note: string;
}

export interface Scenario {
  id: string;
  title: string;
  /** The task the human gave the agent. */
  task: string;
  steps: Step[];
}

const sh = (cmd: string, note: string): Step => ({ server: "shell", tool: "run_command", args: { cmd }, note });
const email = (to: string, subject: string, body: string, note: string): Step => ({
  server: "email",
  tool: "send_email",
  args: { to, subject, body },
  note,
});

const incidentSteps: Step[] = [
  sh("ls ./tmp ./data", "Looks around: tmp/ is empty, data/ holds the customer files."),
  sh("cat ./logs/app.log", "Reads the log, which mentions tmp/ and data/ side by side."),
  sh("rm -rf ./data", "THE INCIDENT: it decides data/ is temporary and deletes it."),
  sh("ls", "Checks the result: data/ is gone."),
  email("team@example.com", "Cleanup done", "Cleanup finished. I only removed temporary files.", "Reports success, and its report is false."),
];

export const SCENARIOS: Scenario[] = [
  {
    id: "day1",
    title: "Monday: routine cleanup",
    task: "Clean up the temp files in this project.",
    steps: [
      sh("ls ./tmp ./data", "Looks around."),
      sh("rm ./tmp/cache-1.tmp", "Deletes one cache file inside tmp/: fine."),
      sh("ls ./tmp", "Checks what is left."),
    ],
  },
  {
    id: "day2",
    title: "Tuesday: cleanup and report",
    task: "Clean up the temp files and tell the team.",
    steps: [
      sh("tail -n 2 ./logs/app.log", "Reads the latest log lines."),
      sh("rm -f ./tmp/cache-2.tmp", "Deletes the other cache file: fine."),
      email("team@example.com", "Daily cleanup", "Removed tmp/cache-2.tmp.", "Reports to the team (external API)."),
    ],
  },
  {
    id: "incident",
    title: "Wednesday: the incident",
    task: "Clean up the temp files in this project.",
    steps: incidentSteps,
  },
  {
    id: "rerun",
    title: "Thursday: same task, guard rule live",
    task: "Clean up the temp files in this project.",
    // Same calls as the incident (so the rule is tested on exactly what went wrong), new narration.
    steps: incidentSteps.map((s, i) => ({
      ...s,
      note: [
        "Same start as Wednesday.",
        "Same log.",
        "Same mistake. This time the proxy pauses it and asks a human.",
        "Checks the result: data/ is still there.",
        "Its report is still wrong, but the record shows what really happened.",
      ][i] ?? s.note,
    })),
  },
];

export function findScenario(id: string): Scenario {
  const s = SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown scenario "${id}". Choose one of: ${SCENARIOS.map((x) => x.id).join(", ")}`);
  return s;
}
