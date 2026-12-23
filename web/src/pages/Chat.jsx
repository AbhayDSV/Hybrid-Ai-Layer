import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api } from "../api";
import { useSession } from "../auth/SessionContext";
import { Badge, ROUTE_LABELS, Spinner, errorText, formatDate, providerLabel } from "../components/ui";

const SUGGESTIONS = [
  "What is our leave policy?",
  "Give me my last 5 emails",
  "Show my open deals in CRM",
  "Who won the 2023 ICC Cricket World Cup?"
];

function ZohoBanner({ status, onConnect, busy, notice }) {
  if (status === "not_permitted") return null;

  if (status === "authorized") {
    return notice ? (
      <div className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800">
        {notice}
      </div>
    ) : null;
  }

  return (
    <div className="mb-3 flex flex-col gap-2 rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-900 sm:flex-row sm:items-center sm:justify-between">
      <span>{notice || "Connect your Zoho account so the assistant can use your Zoho apps (Mail, CRM, Desk, Calendar…)."}</span>
      <button className="btn-primary shrink-0" onClick={onConnect} disabled={busy}>
        {busy && <Spinner />} Connect Zoho
      </button>
    </div>
  );
}

function Citations({ citations }) {
  if (!citations?.length) return null;

  return (
    <div className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
      <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Sources</div>
      {citations.map(citation => (
        <div key={citation.source_id} className="flex gap-2 text-xs text-slate-600">
          <span className="font-mono text-slate-400">{citation.source_id}</span>
          {citation.type === "tool" ? (
            <span className="min-w-0">
              <span className="font-medium text-slate-700">Zoho {citation.app}</span>
              {" · "}<span className="font-mono">{citation.tool}</span>
            </span>
          ) : citation.type === "email" ? (
            <span className="min-w-0">
              <span className="font-medium text-slate-700">{citation.subject}</span>
              {" · "}{citation.from || "unknown sender"}
              {" · "}{formatDate(citation.received_at)}
            </span>
          ) : (
            <span className="min-w-0">
              <span className="font-medium text-slate-700">{citation.document_name}</span>
              {citation.page_number ? ` · page ${citation.page_number}` : ""}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

// Records returned by Zoho tools, shown as-is so users see the real
// data even if the model's summary is brief.
function ToolData({ data }) {
  if (!data?.length) return null;

  return (
    <div className="mt-3 space-y-3">
      {data.map((block, index) => {
        const columns = [...new Set(block.records.flatMap(record => Object.keys(record)))].slice(0, 8);

        return (
          <div key={`${block.tool}-${index}`}>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-400">
              Zoho {block.app} · {block.records.length} record{block.records.length > 1 ? "s" : ""}
            </div>
            <div className="overflow-x-auto rounded-lg border border-slate-200">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50">
                  <tr>
                    {columns.map(column => (
                      <th key={column} className="whitespace-nowrap px-3 py-2 text-left font-semibold text-slate-500">
                        {column.replace(/_/g, " ")}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {block.records.map((record, row) => (
                    <tr key={row}>
                      {columns.map(column => (
                        <td key={column} className="max-w-[16rem] truncate px-3 py-2 text-slate-700" title={String(record[column] ?? "")}>
                          {record[column] === null || record[column] === undefined ? "—" : String(record[column])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// A Zoho action that changes data. It runs only after Confirm,
// with exactly the arguments shown here.
function PendingAction({ action, onDecide }) {
  const [busy, setBusy] = useState(null);
  const [decided, setDecided] = useState(null);

  async function decide(decision) {
    setBusy(decision);
    const ok = await onDecide(action.action_id, decision);
    setBusy(null);
    if (ok) setDecided(decision);
  }

  return (
    <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-amber-900">
        <span>Zoho {action.app}</span>
        <span className="font-mono text-xs">{action.tool}</span>
      </div>
      {action.reason && <p className="mt-1 text-xs text-amber-800">{action.reason}</p>}
      <pre className="mt-2 max-h-60 overflow-auto rounded-md bg-white p-2 text-xs text-slate-700">
        {JSON.stringify(action.arguments, null, 2)}
      </pre>
      {decided ? (
        <p className="mt-2 text-xs font-medium text-amber-900">
          {decided === "confirm" ? "Confirmed." : "Cancelled."}
        </p>
      ) : (
        <div className="mt-3 flex gap-2">
          <button className="btn-primary" disabled={Boolean(busy)} onClick={() => decide("confirm")}>
            {busy === "confirm" && <Spinner />} Confirm
          </button>
          <button className="btn-secondary" disabled={Boolean(busy)} onClick={() => decide("cancel")}>
            {busy === "cancel" && <Spinner />} Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function AnswerMeta({ message }) {
  const route = ROUTE_LABELS[message.route] || ROUTE_LABELS.none;
  const provider = providerLabel(message.provider);

  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      <Badge tone={route.tone} title="How the question was answered">{route.label}</Badge>
      <Badge tone={provider.tone} title={message.model || ""}>
        {provider.label}{message.model ? ` · ${message.model}` : ""}
      </Badge>
      {message.escalated && <Badge tone="amber" title="The local model could not answer confidently">Escalated</Badge>}
      {message.tools?.length > 0 && (
        <Badge tone="sky" title={message.tools.join(", ")}>
          {message.tools.length} MCP tool call{message.tools.length > 1 ? "s" : ""}
        </Badge>
      )}
      {typeof message.processing_time_ms === "number" && (
        <span className="text-xs text-slate-400">{(message.processing_time_ms / 1000).toFixed(1)}s</span>
      )}
    </div>
  );
}

export default function Chat() {
  const { session, reload } = useSession();
  const [params, setParams] = useSearchParams();
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [notice, setNotice] = useState(null);
  const endRef = useRef(null);

  // Result of the Zoho OAuth round trip (?zoho=connected|failed|denied).
  useEffect(() => {
    const outcome = params.get("zoho");
    if (!outcome) return;

    setNotice(
      outcome === "connected"
        ? "Zoho connected. You can now ask about your Zoho apps."
        : outcome === "denied"
          ? "Zoho access was not granted."
          : "Zoho could not be connected. Please try again."
    );
    params.delete("zoho");
    setParams(params, { replace: true });
    reload();
  }, [params, setParams, reload]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  async function connectZoho() {
    setConnecting(true);
    try {
      const result = await api.connectZoho();
      window.location.assign(result.authorizationUrl);
    } catch (error) {
      setNotice(`Could not start Zoho connection (${errorText(error)}).`);
      setConnecting(false);
    }
  }

  async function decideAction(actionId, decision) {
    try {
      const result = await api.decideAction(actionId, decision);
      setMessages(current => [...current, { role: "assistant", ...result, text: result.answer }]);
      if (result.action === "connect_zoho") reload();
      return true;
    } catch (error) {
      setMessages(current => [
        ...current,
        {
          role: "assistant",
          error: true,
          text: error.code === "ACTION_NOT_FOUND"
            ? "This action has expired or was already handled."
            : `The action could not be completed (${errorText(error)}).`
        }
      ]);
      return error.code === "ACTION_NOT_FOUND";
    }
  }

  async function ask(question) {
    const query = question.trim();
    if (!query || sending) return;

    setInput("");
    setMessages(current => [...current, { role: "user", text: query }]);
    setSending(true);

    try {
      const result = await api.chat(query);
      setMessages(current => [...current, { role: "assistant", ...result, text: result.answer }]);

      if (result.action === "connect_zoho") reload();
    } catch (error) {
      setMessages(current => [
        ...current,
        { role: "assistant", error: true, text: `The assistant could not answer (${errorText(error)}).` }
      ]);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex h-[calc(100vh-57px)] flex-col lg:h-screen">
      <div className="flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto max-w-3xl">
          <ZohoBanner
            status={session.connections.zoho}
            onConnect={connectZoho}
            busy={connecting}
            notice={notice}
          />

          {messages.length === 0 && (
            <div className="mt-16 text-center">
              <h1 className="text-2xl font-semibold text-slate-900">How can I help?</h1>
              <p className="mt-2 text-sm text-slate-500">
                Questions are answered by the local model first. Company questions use your
                organization's documents, Zoho questions (mail, CRM, desk, calendar) use your Zoho
                apps, and anything that changes Zoho data asks for your confirmation. Harder questions
                can escalate to Amazon Bedrock.
              </p>
              <div className="mt-6 flex flex-wrap justify-center gap-2">
                {SUGGESTIONS.map(text => (
                  <button key={text} className="btn-secondary" onClick={() => ask(text)}>{text}</button>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-4">
            {messages.map((message, index) =>
              message.role === "user" ? (
                <div key={index} className="flex justify-end">
                  <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-sm bg-indigo-600 px-4 py-2.5 text-sm text-white">
                    {message.text}
                  </div>
                </div>
              ) : (
                <div key={index} className="flex justify-start">
                  <div className={`max-w-[90%] rounded-2xl rounded-bl-sm border px-4 py-3 text-sm ${
                    message.error ? "border-red-200 bg-red-50 text-red-700" : "border-slate-200 bg-white text-slate-800"
                  }`}>
                    <div className="whitespace-pre-wrap">{message.text}</div>
                    {message.action === "connect_zoho" && (
                      <button className="btn-primary mt-3" onClick={connectZoho} disabled={connecting}>
                        {connecting && <Spinner />} Connect Zoho
                      </button>
                    )}
                    {message.pending_action && (
                      <PendingAction action={message.pending_action} onDecide={decideAction} />
                    )}
                    <ToolData data={message.data} />
                    <Citations citations={message.citations} />
                    {!message.error && <AnswerMeta message={message} />}
                  </div>
                </div>
              )
            )}

            {sending && (
              <div className="flex items-center gap-2 text-sm text-slate-500">
                <Spinner /> Thinking…
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>
      </div>

      <form
        className="border-t border-slate-200 bg-white px-4 py-3"
        onSubmit={event => {
          event.preventDefault();
          ask(input);
        }}
      >
        <div className="mx-auto flex max-w-3xl gap-2">
          <textarea
            className="input min-h-[44px] resize-none"
            rows={1}
            maxLength={4000}
            placeholder="Ask a question…"
            value={input}
            onChange={event => setInput(event.target.value)}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                ask(input);
              }
            }}
          />
          <button className="btn-primary" type="submit" disabled={sending || !input.trim()}>
            Send
          </button>
        </div>
      </form>
    </div>
  );
}
