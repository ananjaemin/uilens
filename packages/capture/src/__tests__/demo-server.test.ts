import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { openDemo } from "../demo-server.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
});

it("removes exit listeners and startup timers on every failed demo launch", async () => {
  vi.useFakeTimers();
  const listeners = process.listenerCount("exit");
  const timers = vi.getTimerCount();
  for (let i = 0; i < 9; i++) {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill: vi.fn() });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
    const starting = openDemo("webapp-target");
    if (i % 3 === 0) child.emit("error", new Error("spawn failed"));
    else if (i % 3 === 1) child.emit("exit", 2);
    else vi.advanceTimersByTime(10_000);
    await expect(starting).rejects.toThrow(/spawn failed|exited with code 2|did not start/);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(process.listenerCount("exit")).toBe(listeners);
    expect(vi.getTimerCount()).toBe(timers);
  }
});
