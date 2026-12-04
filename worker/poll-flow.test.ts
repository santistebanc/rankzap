import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness, unstable_readConfig } from "wrangler";
import { type CreatePollResponse, type PollAction, type ServerMessage } from "../src/lib/protocol";
import { computeTally } from "../src/lib/tally";

const { main, compatibility_date, durable_objects, migrations } = unstable_readConfig({ config: "./wrangler.jsonc" });
const service = createTestHarness({
  workers: [{ config: { name: "rankzap", main, compatibility_date, durable_objects, migrations } }],
});
let baseUrl: URL;

beforeAll(async () => {
  ({ url: baseUrl } = await service.listen());
}, 30_000);

afterAll(() => service.close(), 30_000);

function receive<T extends ServerMessage>(
  socket: WebSocket,
  matches: (message: ServerMessage) => message is T,
): Promise<T> {
  const signal = AbortSignal.timeout(1_800);
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("Poll response did not arrive")), { once: true });
    const onMessage = (event: MessageEvent) => {
      const message = JSON.parse(String(event.data)) as ServerMessage;
      if (matches(message)) {
        socket.removeEventListener("message", onMessage);
        resolve(message);
      }
    };
    socket.addEventListener("message", onMessage, { signal });
  });
}

type Snapshot = Extract<ServerMessage, { type: "snapshot" }>;
type Result = Extract<ServerMessage, { type: "result" }>;

function snapshot(socket: WebSocket, ready: (message: Snapshot) => boolean) {
  return receive(socket, (message): message is Snapshot => message.type === "snapshot" && ready(message));
}

async function send(socket: WebSocket, id: number, action: PollAction) {
  const result = receive(socket, (message): message is Result => message.type === "result" && message.id === id);
  socket.send(JSON.stringify({ id, action }));
  expect(await result).toEqual({ type: "result", id, ok: true });
}

it("task 371: counts two voters in the same live poll", async () => {
  const response = await fetch(new URL("/api/polls", baseUrl), { method: "POST", body: "{}" });
  expect(response.status).toBe(201);
  const { id, hostKey } = (await response.json()) as CreatePollResponse;
  expect(id).toMatch(/^[A-Z0-9]{4}$/);

  const socketUrl = (viewer: Record<string, string>) => {
    const url = new URL("/api/polls/" + id + "/ws", baseUrl);
    url.protocol = "ws:";
    url.search = new URLSearchParams(viewer).toString();
    return url.href;
  };
  const host = new WebSocket(socketUrl({ host: hostKey }));
  const ana = new WebSocket(socketUrl({ user: "voter-a" }));
  const bob = new WebSocket(socketUrl({ user: "voter-b" }));

  try {
    await Promise.all([
      snapshot(host, ({ you }) => you.isHost),
      snapshot(ana, ({ you }) => you.userId === "voter-a"),
      snapshot(bob, ({ you }) => you.userId === "voter-b"),
    ]);
    const [options] = await Promise.all([
      snapshot(host, ({ poll }) => poll.options.length === 2),
      send(host, 1, { type: "addOptions", texts: ["Train", "Bus"] }),
    ]);
    const [train, bus] = options.poll.options;

    await Promise.all([
      send(ana, 1, { type: "join", name: "Ana", mode: "voting" }),
      send(bob, 1, { type: "join", name: "Bob", mode: "voting" }),
    ]);
    const [{ poll }] = await Promise.all([
      snapshot(host, ({ poll }) => poll.votes.length === 2),
      send(ana, 2, { type: "vote", ranking: [train.id, bus.id], newOptions: [] }),
      send(bob, 2, { type: "vote", ranking: [train.id, bus.id], newOptions: [] }),
    ]);

    expect(poll.votes.map(({ userId }) => userId).sort()).toEqual(["voter-a", "voter-b"]);
    expect(computeTally({ options: poll.options, votes: poll.votes, mode: "borda" })[0].optionId).toBe(train.id);
  } finally {
    for (const socket of [host, ana, bob]) socket.close();
  }
}, 2_000);
