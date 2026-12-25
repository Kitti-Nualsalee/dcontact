const c = /* @__PURE__ */ new Set([
  "dphone.ready",
  "dphone.screenpop",
  "dphone.call.result",
  "dphone.call.ended",
  "dphone.activity",
  "dphone.error"
]);
function d(s) {
  if (!s || typeof s != "object" || Array.isArray(s)) return null;
  const t = s;
  if (t.v !== 1 || typeof t.type != "string" || !c.has(t.type) || t.type === "dphone.activity" && typeof s.interactionId != "string")
    return null;
  if (t.type === "dphone.call.result") {
    const n = s;
    if (typeof n.requestId != "string" || typeof n.status != "string") return null;
  }
  if (t.type === "dphone.call.ended") {
    const n = s;
    if (typeof n.interactionId != "string" || typeof n.outcome != "string") return null;
  }
  return s;
}
class h {
  constructor(t) {
    this.options = t;
  }
  ready = null;
  /** interaction id of the call being talked on */
  activeCall = null;
  queue = [];
  calls = /* @__PURE__ */ new Map();
  get capabilities() {
    return this.ready?.capabilities ?? null;
  }
  get hasActiveCall() {
    return this.activeCall !== null;
  }
  /** word about an earlier call may come late, while the next one is being talked on */
  over(t) {
    this.activeCall === t && (this.activeCall = null);
  }
  /** handler of `message` on the host's window — returns true when it is a message from this dphone */
  handle(t) {
    const n = this.options.target();
    if (!n || t.origin !== this.options.dphoneOrigin || t.source !== n)
      return !1;
    const e = d(t.data);
    if (!e) return !1;
    switch (e.type) {
      case "dphone.ready":
        this.ready = e, this.options.emit("ready", e);
        for (const i of this.queue.splice(0)) this.post(i);
        break;
      case "dphone.screenpop":
        (e.callState === "ACTIVE" || e.callState === "HELD") && (this.activeCall = e.interactionId), e.callState === "ENDED" && this.over(e.interactionId), this.options.emit("screenpop", e);
        break;
      case "dphone.activity":
        this.over(e.interactionId), this.activity(e);
        break;
      case "dphone.call.result": {
        this.options.emit("callresult", e);
        const i = this.calls.get(e.requestId);
        i && e.status !== "prefilled" && (this.calls.delete(e.requestId), i.resolve(e));
        break;
      }
      case "dphone.call.ended":
        this.over(e.interactionId), this.options.emit("callended", e);
        break;
      case "dphone.error": {
        this.options.emit("error", e);
        const i = e.requestId ? this.calls.get(e.requestId) : void 0;
        i && e.requestId && (this.calls.delete(e.requestId), i.reject(new Error(e.code)));
        break;
      }
    }
    return !0;
  }
  /** fill in a number in dphone — the agent must press call themselves; resolves with the final result (not `prefilled`) */
  call(t, n = {}) {
    const e = this.options.requestId(), i = {
      v: 1,
      type: "dphone.call",
      requestId: e,
      number: t,
      ...n.contactId ? { contactId: n.contactId } : {}
    }, o = new Promise((l, r) => {
      this.calls.set(e, { resolve: l, reject: r });
    });
    return this.ready ? this.post(i) : this.queue.push(i), o;
  }
  async activity(t) {
    const n = this.options.emit("activity", t);
    try {
      await Promise.all(n);
    } catch {
      return;
    }
    this.post({ v: 1, type: "dphone.activity.ack", interactionId: t.interactionId });
  }
  post(t) {
    this.options.target()?.postMessage(t, this.options.dphoneOrigin);
  }
}
const a = "dphone-launcher";
class u extends Event {
  constructor(t, n) {
    super(t), this.detail = n;
  }
  pending = [];
  waitUntil(t) {
    this.pending.push(t);
  }
}
const p = {
  ready: "ready",
  screenpop: "screenpop",
  activity: "activity",
  callresult: "callresult",
  callended: "callended",
  // the DOM's `error` already has its meaning (load failure), so the name is separated
  error: "dphoneerror"
};
function f() {
  try {
    return new URL(import.meta.url).origin;
  } catch {
    return "";
  }
}
class y extends HTMLElement {
  static observedAttributes = ["tenant"];
  iframe = null;
  core = null;
  onMessage = (t) => this.core?.handle(t);
  onBeforeUnload = (t) => {
    this.core?.hasActiveCall && (t.preventDefault(), t.returnValue = "");
  };
  get dphoneOrigin() {
    return this.getAttribute("origin") ?? f();
  }
  get capabilities() {
    return this.core?.capabilities ?? null;
  }
  connectedCallback() {
    this.render(), window.addEventListener("message", this.onMessage), window.addEventListener("beforeunload", this.onBeforeUnload);
  }
  disconnectedCallback() {
    window.removeEventListener("message", this.onMessage), window.removeEventListener("beforeunload", this.onBeforeUnload), this.iframe?.remove(), this.iframe = null, this.core = null;
  }
  attributeChangedCallback() {
    this.isConnected && this.render();
  }
  /** fill in a number in dphone for the agent to press call themselves — resolves with a result without PII */
  call(t, n = {}) {
    return this.core ? this.core.call(t, n) : Promise.reject(new Error("dphone-launcher is not connected"));
  }
  render() {
    const t = this.getAttribute("tenant"), n = this.dphoneOrigin;
    if (this.iframe?.remove(), this.iframe = null, this.core = null, !t || !n) return;
    const e = document.createElement("iframe"), i = new URL("/dphone/embed", n);
    i.searchParams.set("tenant", t), e.src = i.toString(), e.title = this.getAttribute("label") ?? "dphone", e.allow = "microphone; autoplay", e.setAttribute("sandbox", "allow-scripts allow-same-origin allow-popups allow-forms"), e.style.width = "100%", e.style.height = "100%", e.style.border = "0", this.style.display || (this.style.display = "block"), this.append(e), this.iframe = e, this.core = new h({
      dphoneOrigin: n,
      target: () => e.contentWindow,
      requestId: () => crypto.randomUUID(),
      emit: (o, l) => {
        const r = new u(p[o], l);
        return this.dispatchEvent(r), r.pending;
      }
    });
  }
}
typeof customElements < "u" && !customElements.get(a) && customElements.define(a, y);
export {
  a as DPHONE_LAUNCHER_TAG,
  y as DphoneLauncherElement,
  u as DphoneLauncherEvent
};
