#!/usr/bin/env node
// Fake `tirion` for tests. Never calls a model or the network.
//   FAKE_TIRION_EXIT=<n>          exit code (default 0)
//   FAKE_TIRION_BADJSON=1         print non-JSON instead of the result
//   FAKE_TIRION_HANG=1            sleep forever
//   FAKE_TIRION_VORTEX_EXIT=<n>   exit code of `vortex status` (default 0)
//   FAKE_TIRION_DOCTOR=error|badjson   make `doctor --json` fail
const args = process.argv.slice(2);
const env = process.env;

function finish(code) {
  process.exitCode = code;
}

if (args[0] === "vortex" && args[1] === "status") {
  const code = Number(env.FAKE_TIRION_VORTEX_EXIT ?? "0");
  if (code === 0) process.stdout.write("vortex: ready\n");
  else process.stderr.write("vortex: not configured\n");
  finish(code);
} else if (args[0] === "doctor") {
  const mode = env.FAKE_TIRION_DOCTOR ?? "";
  if (mode === "badjson") {
    process.stdout.write("doctor is unhappy\n");
    finish(1);
  } else if (mode === "error") {
    process.stdout.write(JSON.stringify({ schema: 1, command: "doctor", error: { message: "no provider is configured" } }));
    finish(1);
  } else {
    process.stdout.write(JSON.stringify({ schema: 1, command: "doctor", data: { ok: true, version: "0.4.0.980" } }));
    finish(0);
  }
} else if (env.FAKE_TIRION_HANG === "1") {
  setInterval(() => undefined, 1000);
} else {
  for (let i = 1; i <= 50; i++) process.stderr.write(`stderr line ${i}\n`);
  if (env.FAKE_TIRION_BADJSON === "1") {
    process.stdout.write("this is not json\n");
  } else {
    const exitCode = Number(env.FAKE_TIRION_EXIT ?? "0");
    const result = {
      final_text: JSON.stringify({ args, vortexProject: env.TIRION_VORTEX_PROJECT ?? null, cwd: process.cwd() }),
      outcome: { status: exitCode === 0 ? "completed" : "failed" },
      session_id: "sess_fake0001",
      exit_code: exitCode,
      exit_classification: exitCode === 0 ? "success" : "failure",
      stop_reason: "end_turn",
      usage: {
        turn: {
          input_tokens: 1200,
          output_tokens: 340,
          cached_input_tokens: 800,
          estimated_usd_micros: 123456,
          subscription_covered_usd_micros: 123456,
        },
      },
      pricing: { estimate_only: true },
      extra_field_to_ignore: [1, 2, 3],
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }
  finish(Number(env.FAKE_TIRION_EXIT ?? "0"));
}
