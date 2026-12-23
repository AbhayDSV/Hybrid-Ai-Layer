import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { Badge, ROUTE_LABELS, Spinner, providerLabel } from "../components/ui";

const MODES = [
  { value: "auto", label: "Auto", hint: "Documents first, then general knowledge" },
  { value: "rag", label: "Documents only", hint: "Answer only from uploaded documents" },
  { value: "general", label: "General", hint: "Skip the documents" }
];

function Citations({ citations }) {
  if (!citations?.length) return null;

  return (
    <div className="mt-3 space-y-1.5 border-t border-slate-100 pt-3">
      <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">Sources</div>
      {citations.map(citation => (
        <div key={citation.source_id} className="flex gap-2 text-xs text-slate-600">
          <span className="font-mono text-slate-400">{citation.source_id}</span>
          <span className="min-w-0">
            <span className="font-medium text-slate-700">{citation.document_name}</span>
            {citation.page_number ? ` · page ${citation.page_number}` : ""}
          </span>
        </div>
      ))}
    </div>
  );
}

function AnswerMeta({ message }) {
  const route = ROUTE_LABELS[message.route];
  const provider = providerLabel(message.provider);

  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      {route && <Badge tone={route.tone} title="Where the answer came from">{route.label}</Badge>}
      <Badge tone={provider.tone} title={message.model || ""}>
        {provider.label}{message.model ? ` · ${message.model}` : ""}
      </Badge>
      {message.escalated && <Badge tone="amber" title="The local model could not answer confidently">Escalated</Badge>}
      {typeof message.processing_time_ms === "number" && (
        <span className="text-xs text-slate-400">{(message.processing_time_ms / 1000).toFixed(1)}s</span>
      )}
    </div>
  );
}

export default function Chat() {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState("");
  const [mode, setMode] = useState("auto");
  const [documentId, setDocumentId] = useState("");
  const [documents, setDocuments] = useState([]);
  const [sending, setSending] = useState(false);
  const endRef = useRef(null);

  // Ready documents, for limiting a question to one document.
  useEffect(() => {
    api.documents()
      .then(result => setDocuments(result.documents.filter(doc => doc.status === "processed")))
      .catch(() => setDocuments([]));
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);

  async function ask(question) {
    const query = question.trim();
    if (!query || sending) return;

    setInput("");
    setMessages(current => [...current, { role: "user", text: query }]);
    setSending(true);

    try {
      const result = await api.chat({ query, mode, documentId });
      setMessages(current => [...current, { role: "assistant", ...result, text: result.answer }]);
    } catch (error) {
      setMessages(current => [
        ...current,
        { role: "assistant", error: true, text: `The assistant could not answer: ${error.message}` }
      ]);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex h-[calc(100vh-57px)] flex-col lg:h-screen">
      <div className="flex-1 overflow-y-auto px-4 py-6">
        <div className="mx-auto max-w-3xl">
          {messages.length === 0 && (
            <div className="mt-16 text-center">
              <h1 className="text-2xl font-semibold text-slate-900">Ask your documents</h1>
              <p className="mt-2 text-sm text-slate-500">
                Questions are answered from your uploaded documents, with sources. The local model
                answers first; harder questions can escalate to Amazon Bedrock if enabled.
              </p>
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
        <div className="mx-auto max-w-3xl space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="inline-flex rounded-lg border border-slate-200 p-0.5" role="radiogroup" aria-label="Answer source">
              {MODES.map(option => {
                const disabled = option.value === "general" && Boolean(documentId);

                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={mode === option.value}
                    title={option.hint}
                    disabled={disabled}
                    onClick={() => setMode(option.value)}
                    className={`rounded-md px-2.5 py-1 font-medium transition disabled:opacity-40 ${
                      mode === option.value ? "bg-indigo-600 text-white" : "text-slate-600 hover:bg-slate-100"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            {documents.length > 0 && mode !== "general" && (
              <select
                className="input w-auto max-w-xs py-1 text-xs"
                value={documentId}
                onChange={event => setDocumentId(event.target.value)}
                aria-label="Limit to one document"
              >
                <option value="">All documents</option>
                {documents.map(doc => (
                  <option key={doc.documentId} value={doc.documentId}>{doc.originalName}</option>
                ))}
              </select>
            )}
          </div>

          <div className="flex gap-2">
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
        </div>
      </form>
    </div>
  );
}
