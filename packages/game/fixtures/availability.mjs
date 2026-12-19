import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeHost } from "@opendesignai/contracts/testing";
import { act } from "react";

export function checkAvailability({ browser, entry, manifest }) {
  const home = "/studios/game";
  const routes = [home, home + "?mode=game"];
  const sendSelector = "[data-game-home] [data-primary], .om-sa-send-btn";
  for (const returnTo of routes) for (const recovery of ["retry", "event"]) {
    test(`a redirect draft survives an unavailable session and restores once after ${recovery} at ${returnTo}`, async t => {
      const { document } = browser(t, returnTo);
      const element = document.body.appendChild(document.createElement("div"));
      const text = "Make a winter platformer";
      const savedAt = Date.now();
      const draft = JSON.stringify({ text, modeId: "game", savedAt, returnTo });
      const pendingIntent = {
        action: "game_draft", returnTo, idempotencyKey: "game:redirect", data: { draft, savedAt, owner: null },
      };
      const host = createFakeHost({
        product: manifest.name, state: { account: { state: "unavailable" }, pendingIntent },
      });
      const { mount } = await import(entry);
      const editor = () => element.querySelector('[contenteditable="true"]');
      const clears = () => host.calls.filter(call => call.method === "clearPendingIntent").length;
      for (let cycle = 0; cycle < 2; cycle++) {
        let handle;
        await act(async () => { handle = await mount(element, host.context()); });
        try {
          assert.ok(!editor().textContent.includes(text));
          if (cycle === 0) {
            assert.deepEqual(host.state.pendingIntent, pendingIntent);
            assert.equal(clears(), 0);
            const retry = () => element.querySelector(sendSelector).click();
            await act(async () => { retry(); });
            assert.equal(clears(), 0);
            host.state.account = recovery === "retry"
              ? { state: "signed-in", user: { id: "owner" } } : { state: "signed-out" };
            await act(async () => {
              if (recovery === "retry") retry();
              else host.emit("session@1", "accountChanged", host.state.account);
            });
            for (let i = 0; i < 50 && element.querySelector("[data-game-home]"); i++) {
              await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
            }
            assert.equal(editor().textContent, text);
            await act(async () => { host.emit("session@1", "accountChanged", host.state.account); });
            assert.equal(host.state.pendingIntent, null);
          }
          assert.equal(clears(), 1);
        } finally {
          await act(async () => handle.unmount());
        }
        assert.equal(host.activeSubscriptions(), 0);
      }
    });
  }

  const capabilities = [...manifest.od.capabilities, ...manifest.od.optionalCapabilities];
  for (const mode of ["missing", "degraded"]) {
    const offer = id => mode === "missing"
      ? { capabilities: capabilities.filter(value => value !== id) }
      : { status: { [id]: "degraded" } };

    for (const route of routes) test(`a ${mode} session offers retry without discarding the composer at ${route}`, async t => {
      const { document } = browser(t, route);
      const element = document.body.appendChild(document.createElement("div"));
      const host = createFakeHost({
        product: manifest.name, ...offer("session@1"), state: { account: { state: "unavailable" } },
      });
      const { mount } = await import(entry);
      let handle;
      await act(async () => { handle = await mount(element, host.context()); });
      try {
        const action = () => element.querySelector(sendSelector);
        const label = () => action()?.getAttribute("aria-label") ?? action()?.textContent;
        assert.equal(!!element.querySelector("[data-game-home]"), route === home);
        const editor = element.querySelector('[contenteditable="true"]');
        assert.ok(editor);
        assert.equal(label(), "Retry");
        assert.equal(action().disabled, false);
        host.state.account = { state: "signed-out" };
        await act(async () => { action().click(); });
        assert.equal(label(), mode === "missing" ? "Retry" : "Sign in to send");
        assert.equal(element.querySelector('[contenteditable="true"]'), editor);
        assert.ok(!host.calls.some(call => call.method === "requestSignIn"));
        assert.ok(!host.calls.some(call => call.capability === "billing@1"));
      } finally {
        await act(async () => handle.unmount());
      }
      assert.equal(host.activeSubscriptions(), 0);
    });

    test(`a ${mode} billing capability keeps the signed-in composer usable`, async t => {
      const { document } = browser(t, "/studios/game?mode=game");
      const element = document.body.appendChild(document.createElement("div"));
      t.mock.method(Date, "now", () => Date.parse("2026-12-15T12:00:00Z"));
      const host = createFakeHost({
        product: manifest.name, ...offer("billing@1"),
        state: { account: { state: "signed-in", user: { id: "owner" } }, billing: { available: false } },
      });
      const { mount } = await import(entry);
      let handle;
      await act(async () => { handle = await mount(element, host.context()); });
      try {
        assert.equal(element.querySelector(".om-sa-send-btn")?.getAttribute("aria-label"), "Send");
        await act(async () => { element.querySelector(".om-sa-model-trigger").click(); });
        const upgrade = () => document.querySelector(".om-sa-model-yearend-cta");
        assert.equal(upgrade(), null);
        await act(async () => { host.emit("billing@1", "summaryChanged", { available: true, plan: "free" }); });
        assert.equal(Boolean(upgrade()), mode === "degraded");
        await act(async () => { host.emit("billing@1", "summaryChanged", { available: false }); });
        assert.equal(upgrade(), null);
        const calls = host.calls.filter(call => call.capability === "billing@1");
        if (mode === "missing") assert.deepEqual(calls, []);
        else {
          assert.ok(calls.some(call => call.method === "getSummary"));
          assert.ok(calls.some(call => call.kind === "subscribe"));
        }
        assert.equal(host.state.billingFlows.length, 0);
      } finally {
        await act(async () => handle.unmount());
      }
      assert.equal(host.activeSubscriptions(), 0);
    });
  }
}
