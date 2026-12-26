import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  ACK_STORAGE_PREFIX,
  CLAIM_STORAGE_PREFIX,
  OPERATION_STORAGE_PREFIX,
  PENDING_RETENTION_MS,
  StorageProofError,
  acknowledgementStorageName,
  buildOperationRequest,
  claimStorageName,
  createIdempotencyKey,
  createLifecycleGuard,
  emailRecoveryRequestId,
  emailRecoveryFragment,
  readEmailReceiver,
  persistEmailReceiver,
  formatUtcDate,
  isCanonicalIdempotencyKey,
  listPendingClaims,
  listPendingMutations,
  parseCredentialDelivery,
  parseUpdateAccess,
  persistAcknowledgementOperation,
  persistClaimOperation,
  persistMutationOperation,
  postJson,
  readAcknowledgementOperation,
  readClaimOperation,
  readConfig,
  readMutationOperation,
  readSetupRoute,
  rejectedOperationMessage,
  removePendingOperations,
  startSetupApplication,
} from "../dist/setup/app.mjs";

const root = new URL("../", import.meta.url);
const output = new URL("../dist/setup/", import.meta.url);
const fixedNow = Date.parse("2026-08-10T00:00:00.000Z");

test("email recovery keeps receipt authority durable and out of the URL", () => {
  const id = "9b0f6dce-3457-4a32-a547-5b0f0638aceb";
  const storage = new FakeStorage();
  const receiver = { proof: deterministicKey(14), verified: false, createdAt: fixedNow };
  persistEmailReceiver(storage, id, receiver);
  assert.deepEqual(readEmailReceiver(storage, id, fixedNow), receiver);
  assert.equal(readEmailReceiver(storage, id, fixedNow + PENDING_RETENTION_MS), null);
  assert.equal(emailRecoveryRequestId(emailRecoveryFragment(id)), id);
  assert.equal(emailRecoveryRequestId(`#email-recovery=${id}&code=12345678`), null);
  assert.throws(() => emailRecoveryFragment(receiver.proof));
  assert.throws(() => persistEmailReceiver({setItem() {}, getItem() { return null; }}, id, receiver), StorageProofError);
});

// Exercise the shipped app's event handlers with a tab whose network and visibility
// transitions we control. No request can leave this fixture.
function recoveryTab({ storage = new FakeStorage(), hash = "", search = "?action=replace", lemon = "disabled" } = {}) {
  const element = () => ({
    value: "", textContent: "", dataset: {}, hidden: false,
    addEventListener(type, handler) { this[type] = handler; },
    querySelector: () => ({}), replaceChildren() {}, append() {}, scrollIntoView() {},
  });
  const elements = new Map();
  const field = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const location = { origin: lemon === "test" ? "https://setup-staging.pie-menu-editor.com" : "https://setup.invalid", search, hash };
  const win = { ...element(), location, history: {
    replaceState(_state, _title, fragment) { location.hash = fragment; },
  } };
  const doc = {
    ...element(), visibilityState: "visible", getElementById: field, createElement: element, querySelectorAll: () => [],
    querySelector: selector => ({ content: {
      'meta[name="pme-setup-origin"]': location.origin,
      'meta[name="pme-service-origin"]': "https://service.invalid",
      'meta[name="pme-lemon-mode"]': lemon,
    }[selector] }),
  };
  const calls = [];
  startSetupApplication({
    documentSource: doc, windowSource: win, storage, cryptoSource: globalThis.crypto,
    fetchImplementation: (url, { body }) => new Promise((resolve, reject) => {
      calls.push({ url, body: JSON.parse(body), respond: (data, status = 200) => resolve(Response.json(data, { status })), reject });
    }),
  });
  function visible(value) {
    doc.visibilityState = value ? "visible" : "hidden";
    doc.visibilitychange();
  }
  function send() {
    field("email-recovery-open").click();
    field("email-purchase-key").value = "purchase-input";
    field("email-provider").value = "gumroad";
    return field("email-request-button").click();
  }
  function confirm() {
    field("email-replace-confirmation").checked = true;
    field("email-replace-confirmation").change();
    assert.equal(field("email-confirm-button").disabled, false);
    return field("email-confirm-button").click();
  }
  return { win, calls, location, storage, field, visible, send, confirm };
}

test("switching to mail or losing the send response keeps the original code entry and request ID", async () => {
  for (const outcome of ["accepted", "disconnected", "gateway"]) {
    const tab = recoveryTab();
    const sent = tab.send();
    const request = tab.calls[0];
    const id = request.body.request_id;
    assert.equal(tab.location.hash, emailRecoveryFragment(id));
    tab.visible(false);
    if (outcome === "disconnected") request.reject(new Error("connection lost"));
    else request.respond({}, outcome === "accepted" ? 202 : 502);
    await sent;
    tab.visible(true);
    assert.equal(tab.field("email-code-fields").hidden, false);
    assert.equal(tab.field("email-request-fields").hidden, true);
    assert.equal(tab.field("email-purchase-key").value, "");
    assert.equal(tab.storage.length, 0);
    tab.field("email-code").value = "12345678";
    const verified = tab.field("email-verify-button").click();
    assert.equal(tab.calls.length, 2);
    assert.match(tab.calls[1].url, /\/verify$/);
    assert.equal(tab.calls[1].body.request_id, id);
    tab.visible(false);
    tab.calls[1].respond({ status: "verified" });
    await verified;
    tab.visible(true);
    assert.equal(tab.field("email-confirm-fields").hidden, false);
    assert.equal(tab.field("email-confirm-button").disabled, true);
    assert.equal(tab.field("email-code").value, "");
    assert.doesNotMatch([...tab.storage.values()].join(""), /purchase-input|12345678/);
  }
});

test("leaving before the send response can resume from the fragment, but a different link or cancellation takes precedence", async () => {
  const tab = recoveryTab();
  const pending = tab.send();
  const id = tab.calls[0].body.request_id;
  tab.win.pagehide();
  tab.calls[0].respond({}, 202);
  await pending;
  tab.win.pageshow();
  assert.equal(emailRecoveryRequestId(tab.location.hash), id);
  assert.equal(tab.field("email-code-fields").hidden, false);
  tab.field("email-recovery-cancel").click();
  assert.equal(emailRecoveryRequestId(tab.location.hash), null);
  assert.equal(tab.field("email-recovery-panel").hidden, true);
  const second = tab.send();
  const other = crypto.randomUUID();
  tab.location.hash = emailRecoveryFragment(other);
  tab.win.hashchange();
  tab.calls[1].respond({}, 202);
  await second;
  assert.equal(emailRecoveryRequestId(tab.location.hash), other);
  assert.equal(tab.field("email-code-fields").hidden, false);
  assert.equal(tab.field("message").hidden, true);
});

test("a rejected send clears the provisional link and allows a new request", async () => {
  const tab = recoveryTab();
  const pending = tab.send();
  tab.calls[0].respond({}, 429);
  await pending;
  assert.equal(emailRecoveryRequestId(tab.location.hash), null);
  assert.equal(tab.field("email-request-fields").hidden, false);
  assert.equal(tab.field("email-request-button").disabled, false);
  assert.equal(tab.field("email-code-fields").hidden, true);
  assert.equal(tab.field("message").dataset.kind, "error");
});

test("an explicit verification refusal is distinct from a lost response", async () => {
  const id = crypto.randomUUID();
  const tab = recoveryTab({ hash: emailRecoveryFragment(id) });
  tab.field("email-code").value = "12345678";
  const sent = tab.field("email-verify-button").click();
  tab.calls[0].respond({ status: "unavailable" });
  await sent;
  assert.match(tab.field("message-title").textContent, /code could not be verified/i);
  assert.equal(tab.field("email-code-fields").hidden, false);
  assert.equal(tab.field("email-confirm-fields").hidden, true);
  assert.equal(emailRecoveryRequestId(tab.location.hash), id);
});

test("a lost verification response preserves the receiving browser's proof for another attempt", async () => {
  const id = crypto.randomUUID();
  const tab = recoveryTab({ hash: emailRecoveryFragment(id) });
  tab.field("email-code").value = "12345678";
  const first = tab.field("email-verify-button").click();
  tab.calls[0].reject(new Error("connection lost"));
  await first;
  assert.equal(tab.field("email-code-fields").hidden, false);
  assert.equal(tab.field("email-code").value, "");
  tab.field("email-code").value = "12345678";
  const retry = tab.field("email-verify-button").click();
  assert.deepEqual(tab.calls[1].body, tab.calls[0].body);
  tab.calls[1].respond({ status: "verified" });
  await retry;
  assert.equal(tab.field("email-confirm-button").textContent, "Replace access");
});

test("a hidden or interrupted replacement can be explicitly retrieved with the same proof without storing secrets", async () => {
  for (const interrupted of [false, true]) {
    const id = crypto.randomUUID();
    const storage = new FakeStorage();
    const receiver = { proof: deterministicKey(42), createdAt: Date.now(), verified: true };
    persistEmailReceiver(storage, id, receiver);
    const hash = emailRecoveryFragment(id);
    const tab = recoveryTab({ storage, hash });
    const pending = tab.confirm();
    const delivered = { status: "succeeded", delivery: {
      status: "delivered", delivery_id: "delivery-id", repository_token: "private-token", recovery_secret: "private-recovery",
    } };
    tab.visible(false);
    if (interrupted) tab.calls[0].reject(new Error("connection lost"));
    else tab.calls[0].respond(delivered);
    await pending;
    tab.visible(true);
    assert.equal(tab.calls.length, 1);
    assert.equal(tab.field("repository-token").textContent, "");
    assert.equal(tab.field("recovery-secret").textContent, "");
    assert.match(tab.field("email-confirm-button").textContent, /retrieve/i);
    assert.equal(tab.field("email-replace-confirmation").checked, false);
    assert.equal(tab.field("email-confirm-button").disabled, true);
    assert.doesNotMatch([...storage.values()].join(""), /private-token|private-recovery/);
    const resume = recoveryTab({ storage, hash });
    assert.equal(resume.calls.length, 0);
    assert.equal(resume.field("email-confirm-button").disabled, true);
    const retry = resume.confirm();
    assert.deepEqual(resume.calls[0].body, { request_id: id, receiver_proof: receiver.proof });
    resume.calls[0].respond(delivered);
    await retry;
    assert.equal(resume.field("repository-token").textContent, "private-token");
    assert.equal(resume.field("recovery-secret").textContent, "private-recovery");
  }
});

test("a pending confirmation cannot display credentials after changing links or completing in another tab", async () => {
  for (const changedLink of [true, false]) {
    const id = crypto.randomUUID();
    const storage = new FakeStorage();
    persistEmailReceiver(storage, id, { proof: deterministicKey(43), createdAt: Date.now(), verified: true });
    const tab = recoveryTab({ storage, hash: emailRecoveryFragment(id) });
    const pending = tab.confirm();
    // Navigation and storage changes take effect before their event handlers run.
    if (changedLink) tab.location.hash = emailRecoveryFragment(crypto.randomUUID());
    else storage.removeItem(storage.key(0));
    tab.calls[0].respond({ status: "succeeded", delivery: {
      status: "delivered", delivery_id: "delivery-id", repository_token: "private-token", recovery_secret: "private-recovery",
    } });
    await pending;
    assert.equal(tab.field("repository-token").textContent, "");
    assert.equal(tab.field("recovery-secret").textContent, "");
    assert.equal(tab.field("credentials-panel").hidden, true);
  }
});

test("a late verification cannot restore the receiver another tab finished", async () => {
  const id = crypto.randomUUID();
  const tab = recoveryTab({ hash: emailRecoveryFragment(id) });
  tab.field("email-code").value = "12345678";
  const verification = tab.field("email-verify-button").click();
  const key = tab.storage.key(0);
  tab.storage.removeItem(key);
  tab.win.storage({ key, newValue: null });
  tab.calls[0].respond({ status: "verified" });
  await verification;
  assert.equal(tab.storage.length, 0);
  assert.equal(tab.field("email-confirm-fields").hidden, true);
});

test("a late send result respects verification already completed in another tab", async () => {
  const tab = recoveryTab();
  const pending = tab.send();
  const id = tab.calls[0].body.request_id;
  persistEmailReceiver(tab.storage, id, { proof: deterministicKey(44), createdAt: Date.now(), verified: true });
  tab.calls[0].reject(new Error("connection lost"));
  await pending;
  assert.equal(tab.field("email-confirm-fields").hidden, false);
  assert.equal(tab.field("email-confirm-button").disabled, true);
  assert.equal(tab.field("message").hidden, true);
});

test("idempotency keys canonically encode 32 random bytes", () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => index);
  const cryptoSource = { getRandomValues(target) { target.set(bytes); return target; } };
  const key = createIdempotencyKey(cryptoSource);
  assert.equal(key.length, 43);
  assert.match(key, /^[A-Za-z0-9_-]{43}$/u);
  assert.equal(Buffer.from(key, "base64url").length, 32);
  assert.equal(isCanonicalIdempotencyKey(`${key}=`), false);
});

test("claim operations remain independent and expire after the last attempt", () => {
  const storage = new FakeStorage();
  const first = deterministicKey(1);
  const second = deterministicKey(2);
  persistClaimOperation(storage, first, fixedNow - PENDING_RETENTION_MS + 1);
  persistClaimOperation(storage, second, fixedNow - 1_000);

  assert.deepEqual(
    listPendingClaims(storage, fixedNow).map((entry) => entry.idempotencyKey),
    [second, first],
  );
  persistClaimOperation(storage, first, fixedNow);
  assert.equal(readClaimOperation(storage, first).lastAttemptAt, fixedNow);

  assert.deepEqual(
    listPendingClaims(storage, fixedNow + PENDING_RETENTION_MS).map((entry) => entry.idempotencyKey),
    [],
  );
  assert.equal(storage.getItem(`${CLAIM_STORAGE_PREFIX}${first}`), null);
  assert.equal(storage.getItem(`${CLAIM_STORAGE_PREFIX}${second}`), null);
});

test("Lemon test claim and acknowledgement retries cannot be merged into legacy Gumroad storage", () => {
  const storage = new FakeStorage();
  const key = deterministicKey(30);
  const ack = deterministicKey(31);
  persistClaimOperation(storage,key,fixedNow);
  persistClaimOperation(storage,key,fixedNow + 1,"lemonsqueezy-test");
  persistAcknowledgementOperation(storage,key,ack,fixedNow,"lemonsqueezy-test");
  assert.equal(listPendingClaims(storage,fixedNow)[0].lastAttemptAt,fixedNow);
  assert.equal(listPendingClaims(storage,fixedNow,"lemonsqueezy-test")[0].lastAttemptAt,fixedNow+1);
  assert.equal(readAcknowledgementOperation(storage,key),null);
  assert.equal(readAcknowledgementOperation(storage,key,"lemonsqueezy-test").idempotencyKey,ack);
  assert.notEqual(claimStorageName(key),claimStorageName(key,"lemonsqueezy-test"));
  assert.deepEqual(Object.keys(JSON.parse(storage.getItem(claimStorageName(key,"lemonsqueezy-test")))).sort(),["idempotency_key","last_attempt_at"]);
  removePendingOperations(storage,key,"lemonsqueezy-test");
  assert.equal(readClaimOperation(storage,key,"lemonsqueezy-test"),null);
  assert.equal(readAcknowledgementOperation(storage,key,"lemonsqueezy-test"),null);
  assert.equal(readClaimOperation(storage,key).idempotencyKey,key);
});

test("purchase provider is an exact claim route choice and never a secret-bearing query", () => {
  assert.deepEqual(readSetupRoute({search:"?provider=lemonsqueezy"}),{operation:"claim",provider:"lemonsqueezy"});
  assert.deepEqual(readSetupRoute({search:"?provider=gumroad"}),{operation:"claim",provider:"gumroad"});
  for (const search of ["?provider=unknown","?provider=lemonsqueezy&provider=gumroad",
    "?provider=lemonsqueezy&action=renew","?provider=lemonsqueezy&license_key=secret",
    "?provider=lemonsqueezy&mode=live"]) assert.equal(readSetupRoute({search}),null);
});

test("legacy offer claim retries migrate without losing an open-tab recovery reference", () => {
  const storage = new FakeStorage();
  const key = deterministicKey(24);
  const legacyName = `${CLAIM_STORAGE_PREFIX}annual_access_1_year_offer_v1.${key}`;
  storage.setItem(legacyName, JSON.stringify({
    idempotency_key: key,
    last_attempt_at: new Date(fixedNow).toISOString(),
  }));

  assert.deepEqual(listPendingClaims(storage, fixedNow), [{
    idempotencyKey: key,
    lastAttemptAt: fixedNow,
  }]);
  assert.notEqual(storage.getItem(legacyName), null);
  assert.notEqual(storage.getItem(claimStorageName(key)), null);
  removePendingOperations(storage, key);
  assert.equal(storage.getItem(legacyName), null);
  assert.equal(storage.getItem(claimStorageName(key)), null);
});

test("renewal and reissue retries are isolated and retain no submitted secret", () => {
  const storage = new FakeStorage();
  const renewalKey = deterministicKey(21);
  const reissueKey = deterministicKey(22);
  persistMutationOperation(storage, "renew", renewalKey, fixedNow);
  persistMutationOperation(storage, "reissue", reissueKey, fixedNow - 1_000);

  assert.equal(readMutationOperation(storage, "renew", renewalKey).operation, "renew");
  assert.equal(readMutationOperation(storage, "reissue", reissueKey).operation, "reissue");
  assert.deepEqual(listPendingMutations(storage, "renew", fixedNow), [{
    operation: "renew",
    idempotencyKey: renewalKey,
    lastAttemptAt: fixedNow,
  }]);
  assert.deepEqual(listPendingMutations(storage, "reissue", fixedNow).map((entry) => entry.idempotencyKey), [reissueKey]);
  const serialized = [...storage.values()].join("\n");
  assert.doesNotMatch(serialized, /license|purchase|recovery|credential|token/u);
  assert.equal(storage.getItem(`${OPERATION_STORAGE_PREFIX}renew.${renewalKey}`) !== null, true);
});

test("public setup routes allow only fixed operations", () => {
  assert.deepEqual(readSetupRoute({ search: "" }), { operation: "claim" });
  assert.deepEqual(readSetupRoute({ search: "?action=renew" }), { operation: "renew" });
  assert.deepEqual(readSetupRoute({ search: "?action=status" }), { operation: "status" });
  assert.deepEqual(readSetupRoute({ search: "?action=replace" }), { operation: "reissue" });
  for (const search of [
    "?offer=annual_access_3_year_offer_v1",
    "?offer=buyer_selected_years",
    "?action=renew&offer=annual_access_1_year_offer_v1",
    "?action=unknown",
    "?license_key=secret",
    "?action=status&action=renew",
  ]) {
    assert.equal(readSetupRoute({ search }), null);
  }
});

test("each setup operation emits only its exact service request fields", () => {
  const idempotencyKey = deterministicKey(23);
  const common = {
    idempotencyKey,
    purchaseKey: "purchase-key",
    recoveryCredential: "recovery-secret",
  };
  assert.deepEqual(buildOperationRequest("claim", common), {
    idempotency_key: idempotencyKey,
    license_key: "purchase-key",
  });
  assert.deepEqual(buildOperationRequest("renew", common), {
    idempotency_key: idempotencyKey,
    license_key: "purchase-key",
    recovery_credential: "recovery-secret",
  });
  assert.deepEqual(buildOperationRequest("status", common), {
    recovery_credential: "recovery-secret",
  });
  assert.deepEqual(buildOperationRequest("reissue", common), {
    idempotency_key: idempotencyKey,
    recovery_credential: "recovery-secret",
  });
  assert.throws(() => buildOperationRequest("future-operation", common), /invalid_setup_operation/u);
});

test("update-access responses are bounded to canonical state and UTC date", () => {
  const instant = "2029-08-03T00:00:00.000Z";
  assert.deepEqual(parseUpdateAccess({
    status: "succeeded",
    update_access: { state: "active", updates_through: instant },
  }, true), { state: "active", updatesThrough: instant });
  assert.deepEqual(parseUpdateAccess({
    status: "succeeded",
    update_access: { updates_through: instant },
  }), { updatesThrough: instant });
  assert.deepEqual(parseUpdateAccess({
    status: "succeeded",
    update_access: { state: "expired", updates_through: null },
  }, true), { state: "expired", updatesThrough: null });
  assert.equal(formatUtcDate(instant), "August 3, 2029");
  for (const payload of [
    { status: "succeeded", update_access: { updates_through: instant } },
    { status: "succeeded", update_access: { state: "future", updates_through: instant } },
    { status: "succeeded", update_access: { state: "active", updates_through: "2029-08-03" } },
    { status: "succeeded", update_access: { state: "active", updates_through: null } },
    { status: "failed", update_access: { state: "active", updates_through: instant } },
  ]) {
    assert.equal(parseUpdateAccess(payload, true), null);
  }
});

test("installment receipts use the existing token and payment failures point to Gumroad", async () => {
  for (const [error, kind, title, body] of [
    ["installment_already_claimed", "info", /already set up/, /current Repository token/],
    ["installment_payment_required", "error", /payment on Gumroad/, /payment method/],
  ]) {
    const tab = recoveryTab({ search: "" });
    assert.equal(tab.field("installment-help").hidden, false);
    tab.field("purchase-key").value = "same-key-as-first-receipt";
    const request = tab.field("claim-button").click();
    assert.match(tab.calls[0].url, /claims\/gumroad$/);
    tab.calls[0].respond({ error }, 403);
    await request;
    assert.equal(tab.field("message").dataset.kind, kind);
    assert.match(tab.field("message-title").textContent, title);
    assert.match(tab.field("message-body").textContent, body);
    assert.doesNotMatch(tab.field("message-body").textContent, /Replace access|same-key-as-first-receipt/);
    assert.equal(tab.field("purchase-key").value, "");
    assert.equal(tab.field("credentials-panel").hidden, true);
    assert.equal(tab.storage.length, 0);
    assert.equal(tab.calls.length, 1);
  }
});

test("installment instructions only appear for Gumroad setup", () => {
  const tab = recoveryTab({ search: "", lemon: "test" });
  const provider = tab.field("purchase-provider");
  for (const name of ["lemonsqueezy", "gumroad"]) {
    provider.value = name;
    provider.change();
    assert.equal(tab.field("installment-help").hidden, name !== "gumroad");
  }
  for (const action of ["renew", "status", "replace"]) {
    assert.equal(recoveryTab({ search: "?action=" + action }).field("installment-help").hidden, true);
  }
});

test("no entitlement does not promise expired access to earlier downloads", async () => {
  const tab = recoveryTab({ search: "?action=status" });
  tab.field("recovery-credential").value = "test-secret";
  const request = tab.field("claim-button").click();
  tab.calls[0].respond({ status: "succeeded", update_access: { state: "expired", updates_through: null } });
  await request;
  assert.equal(tab.field("result-state").textContent, "Unavailable");
  assert.match(tab.field("result-summary").textContent, /check your payment on Gumroad/);
  assert.doesNotMatch(tab.field("result-summary").textContent, /remain available/);
});

test("an already registered purchase is routed to replacement instead of a value check", () => {
  const registered = rejectedOperationMessage("claim", "sale_already_claimed");
  assert.equal(registered.title, "This purchase is already set up");
  assert.match(registered.body, /Replace access/);
  assert.match(registered.body, /I lost my Recovery secret/);
  assert.doesNotMatch(registered.body, /Check the values/);

  const generic = "Check the values and try again. If they should be valid, contact support.";
  for (const category of ["invalid_license", "wrong_product", "purchase_not_current", "unknown_error"]) {
    assert.deepEqual(rejectedOperationMessage("claim", category), {
      title: "The purchase could not be used",
      body: generic,
    });
  }
  // The category belongs to the claim route only; other operations keep their own copy.
  assert.deepEqual(rejectedOperationMessage("renew", "sale_already_claimed"), {
    title: "The update extension could not be applied",
    body: generic,
  });
  assert.deepEqual(rejectedOperationMessage("reissue", "sale_already_claimed"), {
    title: "The recovery secret could not be used",
    body: generic,
  });
});

test("durability must be proven by exact storage read-back", () => {
  const key = deterministicKey(3);
  const storage = new FakeStorage({ corruptReads: true });
  assert.throws(() => persistClaimOperation(storage, key, fixedNow), StorageProofError);
});

test("acknowledgement uses a separate stable key and no delivery secret storage", () => {
  const storage = new FakeStorage();
  const claimKey = deterministicKey(4);
  const acknowledgementKey = deterministicKey(5);
  persistClaimOperation(storage, claimKey, fixedNow);
  persistAcknowledgementOperation(storage, claimKey, acknowledgementKey, fixedNow);

  assert.notEqual(claimKey, acknowledgementKey);
  assert.equal(readAcknowledgementOperation(storage, claimKey).idempotencyKey, acknowledgementKey);
  const serialized = storage.getItem(acknowledgementStorageName(claimKey));
  assert.equal(serialized.includes("delivery"), false);
  assert.equal(serialized.includes("recovery"), false);

  removePendingOperations(storage, claimKey);
  assert.equal(storage.getItem(`${CLAIM_STORAGE_PREFIX}${claimKey}`), null);
  assert.equal(storage.getItem(`${ACK_STORAGE_PREFIX}${claimKey}`), null);
});

test("lifecycle invalidation aborts work and rejects late handlers", () => {
  const guard = createLifecycleGuard();
  const first = guard.begin();
  assert.equal(guard.isCurrent(first.epoch), true);
  guard.invalidate();
  assert.equal(first.signal.aborted, true);
  assert.equal(guard.isCurrent(first.epoch), false);
  const second = guard.begin();
  assert.equal(guard.isCurrent(second.epoch), true);
  assert.equal(guard.isCurrent(first.epoch), false);
});

test("claim transport refuses redirects and omits credentials", async () => {
  const calls = [];
  const fetchImplementation = async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ error: "provider_unavailable" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  };
  const controller = new AbortController();
  const value = { idempotency_key: deterministicKey(6), license_key: "purchase-key" };
  const result = await postJson(
    fetchImplementation,
    "https://extensions.pie-menu-editor.com/v1/claims/gumroad",
    value,
    controller.signal,
  );
  assert.equal(result.response.status, 503);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.redirect, "error");
  assert.equal(calls[0].options.mode, "cors");
  assert.equal(calls[0].options.credentials, "omit");
  assert.equal(calls[0].options.cache, "no-store");
  assert.equal(calls[0].options.referrerPolicy, "no-referrer");
  assert.deepEqual(JSON.parse(calls[0].options.body), value);
});

test("claim transport cancels a chunked response before it exceeds the byte limit", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(20_000));
      controller.enqueue(new Uint8Array(20_000));
    },
    cancel() { cancelled = true; },
  });
  const fetchImplementation = async () => new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  await assert.rejects(
    postJson(
      fetchImplementation,
      "https://extensions.pie-menu-editor.com/v1/claims/gumroad",
      { idempotency_key: deterministicKey(7), license_key: "purchase-key" },
      new AbortController().signal,
    ),
    /response_too_large/u,
  );
  assert.equal(cancelled, true);
});

test("only an exact delivered response exposes credential fields", () => {
  const delivered = parseCredentialDelivery({
    status: "succeeded",
    delivery: {
      status: "delivered",
      delivery_id: "delivery-id",
      repository_token: "repository-token",
      recovery_secret: "recovery-secret",
    },
  });
  assert.deepEqual(delivered, {
    kind: "delivered",
    deliveryId: "delivery-id",
    repositoryToken: "repository-token",
    recoverySecret: "recovery-secret",
  });
  for (const payload of [
    null,
    { status: "succeeded", delivery: null },
    { status: "succeeded", delivery: { status: "delivered" } },
    { status: "succeeded", delivery: { status: "future_status", repository_token: "secret" } },
    { status: "failed", delivery: { status: "delivered", repository_token: "secret" } },
  ]) {
    assert.notEqual(parseCredentialDelivery(payload).kind, "delivered");
  }
});

test("generated setup output pins final script and style bytes", async () => {
  const [html, headers, application] = await Promise.all([
    readFile(new URL("index.html", output), "utf8"),
    readFile(new URL("_headers", output), "utf8"),
    readFile(new URL("app.mjs", output), "utf8"),
  ]);
  const applicationHash = `sha384-${createHash("sha384").update(application, "utf8").digest("base64")}`;
  const style = html.match(/<style>([\s\S]*?)<\/style>/u)?.[1];
  assert.equal(typeof style, "string");
  const styleHash = `sha256-${createHash("sha256").update(style, "utf8").digest("base64")}`;

  assert.match(html, new RegExp(`integrity="${escapeRegExp(applicationHash)}"`, "u"));
  assert.match(headers, new RegExp(`script-src '${escapeRegExp(applicationHash)}'`, "u"));
  assert.match(headers, new RegExp(`style-src '${escapeRegExp(styleHash)}'`, "u"));
  assert.match(html, /data-cfasync="false"/u);
  assert.doesNotMatch(headers, /unsafe-inline|'self'/u);
  assert.doesNotMatch(`${html}${headers}`, /__[A-Z0-9_]+__/u);
});

test("generated output is isolated, exact-origin, and deny-by-default", async () => {
  const [html, headers, application, files, sourceFiles] = await Promise.all([
    readFile(new URL("index.html", output), "utf8"),
    readFile(new URL("_headers", output), "utf8"),
    readFile(new URL("app.mjs", output), "utf8"),
    readdir(output),
    readdir(new URL("credential-setup/", root)),
  ]);

  assert.deepEqual(files.sort(), ["_headers", "app.mjs", "index.html"]);
  assert.equal(sourceFiles.some((name) => /\.(?:html|m?js)$/u.test(name)), false);
  assert.match(html, /name="pme-setup-origin" content="https:\/\/setup\.pie-menu-editor\.com"/u);
  assert.match(html, /name="pme-service-origin" content="https:\/\/extensions\.pie-menu-editor\.com"/u);
  assert.match(headers, /connect-src https:\/\/extensions\.pie-menu-editor\.com(?:;|\n)/u);
  assert.match(headers, /Cache-Control: private, no-store, no-transform/u);
  assert.match(headers, /default-src 'none'/u);
  assert.match(headers, /form-action 'none'/u);
  assert.match(headers, /worker-src 'none'/u);
  assert.match(headers, /frame-ancestors 'none'/u);
  assert.match(headers, /Cross-Origin-Opener-Policy: same-origin/u);
  assert.match(headers, /Strict-Transport-Security: max-age=31536000/u);
  assert.doesNotMatch(html, /WIP|example-token|example-recovery/u);
  assert.doesNotMatch(html, /<form\b/u);
  assert.doesNotMatch(html, /discard-button|Discard selected retry/u);
  assert.match(html, /id="setup-title">Set up PME-F/u);
  assert.match(html, /data-operation="claim"/u);
  assert.match(html, /data-operation="renew"/u);
  assert.match(html, /data-operation="status"/u);
  assert.match(html, /data-operation="reissue"/u);
  assert.doesNotMatch(html, /annual_access_|(?:1|3)[ -]year offer/iu);
  assert.match(html, /id="verification-panel"/u);
  assert.match(html, /id="result-panel"[^>]*hidden/u);
  assert.match(html, /id="after-setup-panel"[^>]*hidden/u);
  assert.match(application, /verificationPanel\.hidden = true/u);
  assert.match(application, /repositoryUrl: `\$\{serviceOrigin\}\/v1\/index\.json`/u);
  assert.match(application, /renewalUrl: `\$\{serviceOrigin\}\/v1\/renewals\/gumroad`/u);
  assert.match(application, /reissueUrl: `\$\{serviceOrigin\}\/v1\/recovery\/reissue`/u);
  assert.match(application, /statusUrl: `\$\{serviceOrigin\}\/v1\/update-access\/status`/u);
  assert.match(application, /setupTitle\.textContent = "Save your Repository access information"/u);
  assert.match(application, /setupTitle\.textContent = "Setup complete"/u);
  assert.match(html, /The Repository access token and Recovery secret will not be shown again after setup/u);
  assert.match(html, /Have a password manager, or another secure place you can find years from now/u);
  assert.match(html, /save the Repository access token and Recovery secret\s+before finishing setup/u);
  assert.match(html, /Paste this into Blender's <strong>URL<\/strong> field/u);
  assert.match(html, /Paste this into Blender's <strong>Secret<\/strong> field/u);
  assert.match(html, /Save this outside Blender in a password manager/u);
  assert.match(html, /You will need it to extend updates\s+or replace Repository access/u);
  assert.match(html, /I saved the Repository token and Recovery secret/u);
  assert.match(html, /Open Blender Preferences and select <strong>Get Extensions<\/strong>/u);
  assert.match(html, /Open Installation Guide/u);
  assert.doesNotMatch(html, /Public address|Private|illustrated Installation Guide/u);
  assert.doesNotMatch(application, /Setup was already completed/u);
  assert.doesNotMatch(application, /PUBLIC_OFFER_CODES|offerCode|offer_code/u);
  assert.doesNotMatch(application, /localStorage.*(?:license|purchase|recovery|credential|token)/iu);
  assert.doesNotMatch(application, /(?:location|history)\.(?:assign|replace\(|pushState)/u);
  assert.equal((application.match(/history\.replaceState/g) ?? []).length, 1);
  assert.match(application, /history\.replaceState\(null, "", emailRecoveryFragment\(requestId\)\)/u);

  await assert.rejects(readFile(new URL("setup/index.html", root), "utf8"), { code: "ENOENT" });
});

test("staging build is fail-closed until its fixed service origin is supplied", () => {
  const result = spawnSync(
    process.execPath,
    ["tools/build-setup.mjs", "--target", "staging", "--output", "dist/staging-test"],
    { cwd: new URL("../", import.meta.url), encoding: "utf8", env: { ...process.env, PME_SETUP_STAGING_SERVICE_ORIGIN: "" } },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /service origin is required/u);
});

test("staging build pins one fixed staging setup and service origin", async () => {
  const stagingServiceOrigin = "https://extensions-staging.pie-menu-editor.com";
  const result = spawnSync(
    process.execPath,
    ["tools/build-setup.mjs", "--target", "staging", "--output", "dist/staging-test"],
    {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      env: { ...process.env, PME_SETUP_STAGING_SERVICE_ORIGIN: stagingServiceOrigin },
    },
  );
  assert.equal(result.status, 0, `${result.stderr}${result.stdout}`);
  const [html, headers] = await Promise.all([
    readFile(new URL("../dist/staging-test/index.html", import.meta.url), "utf8"),
    readFile(new URL("../dist/staging-test/_headers", import.meta.url), "utf8"),
  ]);
  assert.match(html, /content="https:\/\/setup-staging\.pie-menu-editor\.com"/u);
  assert.match(html, new RegExp(`content="${escapeRegExp(stagingServiceOrigin)}"`, "u"));
  assert.match(headers, new RegExp(`connect-src ${escapeRegExp(stagingServiceOrigin)}(?:;|\\n)`, "u"));
  assert.doesNotMatch(`${html}${headers}`, /https:\/\/setup\.pie-menu-editor\.com/u);
  assert.doesNotMatch(`${html}${headers}`, /connect-src https:\/\/extensions\.pie-menu-editor\.com(?:;|\n)/u);
});

test("build rejects unknown arguments instead of inferring a target", () => {
  const result = spawnSync(
    process.execPath,
    ["tools/build-setup.mjs", "--target", "production", "--preview-branch", "main"],
    { cwd: new URL("../", import.meta.url), encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /unknown argument/u);
});

test("Lemon test purchase UI requires an explicit staging build", async () => {
  const environment = { ...process.env, PME_SETUP_LEMON_TEST_ENABLED:"true", PME_SETUP_STAGING_SERVICE_ORIGIN:"https://extensions-staging.pie-menu-editor.com" };
  const production = spawnSync(process.execPath,["tools/build-setup.mjs","--target","production"],{cwd:root,encoding:"utf8",env:environment});
  assert.notEqual(production.status,0);
  assert.match(production.stderr,/Lemon test purchases require a staging build/);
  const staging = spawnSync(process.execPath,["tools/build-setup.mjs","--target","staging","--output","dist/lemon-test"],{cwd:root,encoding:"utf8",env:environment});
  assert.equal(staging.status,0,staging.stderr);
  const html = await readFile(new URL("../dist/lemon-test/index.html",import.meta.url),"utf8");
  assert.match(html,/name="pme-lemon-mode" content="test"/);
  assert.match(await readFile(new URL("index.html",output),"utf8"),/name="pme-lemon-mode" content="disabled"/);
});

test("live Setup is opt-in and refuses test/live origin confusion", async () => {
  const environment = { ...process.env, PME_SETUP_LEMON_TEST_ENABLED:"false", PME_SETUP_LEMON_LIVE_ENABLED:"true",
    PME_SETUP_STAGING_SERVICE_ORIGIN:"https://extensions-staging.pie-menu-editor.com" };
  const production = spawnSync(process.execPath,["tools/build-setup.mjs","--target","production","--output","dist/lemon-live"],
    {cwd:root,encoding:"utf8",env:environment});
  assert.equal(production.status,0,production.stderr);
  const html = await readFile(new URL("../dist/lemon-live/index.html",import.meta.url),"utf8");
  assert.match(html,/name="pme-lemon-mode" content="live"/);
  const staging = spawnSync(process.execPath,["tools/build-setup.mjs","--target","staging","--output","dist/lemon-live-invalid"],
    {cwd:root,encoding:"utf8",env:environment});
  assert.notEqual(staging.status,0);
  assert.match(staging.stderr,/Lemon live purchases require a production build/);
  const config = (setupOrigin, serviceOrigin, mode) => readConfig({
    querySelector(selector) { return {content:{
      'meta[name="pme-setup-origin"]':setupOrigin,
      'meta[name="pme-service-origin"]':serviceOrigin,
      'meta[name="pme-lemon-mode"]':mode,
    }[selector]}; },
  }, {origin:setupOrigin,pathname:"/",search:"?provider=lemonsqueezy",hash:""});
  const setup = "https://setup.pie-menu-editor.com", service = "https://extensions.pie-menu-editor.com";
  assert.equal(config(setup,service,"live").lemonMode,"live");
  assert.equal(config(setup,service,"test"),null);
  assert.equal(config(setup,service,"disabled"),null);
  assert.equal(config(setup,"https://extensions-staging.pie-menu-editor.com","live"),null);
  assert.equal(config("https://setup-staging.pie-menu-editor.com",service,"live"),null);
});

test("live Lemon retry storage cannot consume or remove Gumroad or test claims", () => {
  const storage = new FakeStorage(), key = deterministicKey(20), ack = deterministicKey(21);
  for (const provider of ["gumroad","lemonsqueezy-test","lemonsqueezy-live"]) {
    persistClaimOperation(storage,key,fixedNow,provider);
    persistAcknowledgementOperation(storage,key,ack,fixedNow,provider);
  }
  assert.equal(new Set(["gumroad","lemonsqueezy-test","lemonsqueezy-live"].map(p=>claimStorageName(key,p))).size,3);
  removePendingOperations(storage,key,"lemonsqueezy-live");
  assert.equal(readClaimOperation(storage,key,"lemonsqueezy-live"),null);
  assert.equal(readAcknowledgementOperation(storage,key,"lemonsqueezy-live"),null);
  for (const provider of ["gumroad","lemonsqueezy-test"]) {
    assert.equal(readClaimOperation(storage,key,provider).idempotencyKey,key);
    assert.equal(readAcknowledgementOperation(storage,key,provider).idempotencyKey,ack);
  }
});

function deterministicKey(fill) {
  return Buffer.alloc(32, fill).toString("base64url");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

class FakeStorage {
  #values = new Map();
  #corruptReads;

  constructor({ corruptReads = false } = {}) {
    this.#corruptReads = corruptReads;
  }

  get length() { return this.#values.size; }
  values() { return this.#values.values(); }
  key(index) { return [...this.#values.keys()][index] ?? null; }
  getItem(name) {
    const value = this.#values.get(name) ?? null;
    return this.#corruptReads && value !== null ? `${value}x` : value;
  }
  setItem(name, value) { this.#values.set(String(name), String(value)); }
  removeItem(name) { this.#values.delete(String(name)); }
}
