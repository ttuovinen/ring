// A scripted stand-in for a specialist, used by supervisor.test.ts. It runs the same on every
// OS (no shell), talking to ring through the CLI named by RING_TEST_CLI like a real agent would.
// Usage: bun src/test-agent.ts <scenario>
const handle = process.env.RING_HANDLE!;
const cli = process.env.RING_TEST_CLI!;

function ring(...args: string[]): { code: number; out: string } {
  const p = Bun.spawnSync([process.execPath, cli, ...args], { env: process.env });
  return { code: p.exitCode ?? 1, out: p.stdout.toString() };
}
const say = (text: string) => ring("say", handle, text, "--timeout", "0");
const wait = (seconds: number) => ring("wait", handle, "--timeout", String(seconds));
const bye = (text = "") => ring("bye", handle, "--timeout", "0", ...(text ? [text] : []));
function waitReport(out: string): string {
  if (!out.includes("No reply yet")) return "wait: delivered";
  return out.includes("your user") ? "wait: mentions a user" : "wait: nothing new"; // a specialist has no user
}

switch (process.argv[2]) {
  case "echo": // Replies once, waits for the caller, says bye.
    say(`echo from ${process.env.RING_SPECIALIST} in ${process.cwd()}`);
    wait(20);
    bye("done");
    break;
  case "flaky": // Says something, then exits without saying bye.
    say("partial answer");
    process.exit(7);
    break;
  case "quitter": // Answers, says bye and leaves without waiting.
    say("the answer");
    bye();
    break;
  case "checker": // Reports whether wait has anything left to deliver after the prompt was built.
    say(waitReport(wait(0).out));
    break;
  case "follower": // Answers, takes a follow-up, answers again, then says bye.
    say("first answer");
    wait(20);
    say("second answer");
    wait(20);
    bye();
    break;
  case "lingerer": // Says bye, then lingers: the caller can reopen in between.
    say("answer");
    bye();
    if (!wait(10).out.includes("wait, one correction")) process.exit(1);
    break;
  case "dialer": // Tries to place a call of its own, and reports whether that worked.
    say(`dial exit ${ring("dial", "--as", "sub", "hi").code}`);
    break;
  case "sleeper": // Never talks; just runs until stopped.
    await Bun.sleep(60_000);
    break;
  case "stdin": {
    const line = (await Bun.stdin.text()).split("\n").find((l) => l.includes("Your handle"));
    say(`got: ${line}`);
    break;
  }
  default:
    process.exit(2);
}
