import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { api, socketUrl, type Attachment, type ChatMessage, type IncidentSummary, type ServerFrame } from "./api";

export interface UiMessage extends ChatMessage {
  streaming?: boolean;
}

/**
 * Live connection to one channel's Durable Object: history, new messages, the AI's
 * token-by-token replies, typing and presence. Reconnects with backoff, and when the
 * app returns to the foreground.
 */
export function useChannel(channelId: string, token: string | null) {
  const [messages, setMessages] = useState<UiMessage[]>([]);
  const [online, setOnline] = useState<string[]>([]);
  const [typing, setTyping] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [incidents, setIncidents] = useState<Record<string, IncidentSummary>>({});
  const wsRef = useRef<WebSocket | null>(null);
  const typingTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const clearTyping = (name: string) => {
    clearTimeout(typingTimers.current.get(name));
    typingTimers.current.delete(name);
    setTyping([...typingTimers.current.keys()]);
  };

  useEffect(() => {
    if (!token) return;
    let closedOnPurpose = false;
    let delay = 1000;
    let retry: ReturnType<typeof setTimeout> | undefined;

    const handle = (f: ServerFrame) => {
      switch (f.type) {
        case "history":
          // Replaces everything, including half-streamed AI bubbles: the server re-sends any
          // reply that is still streaming (with its text so far) right after the history.
          setMessages(f.messages);
          // Incident status for the alert cards (open, acknowledged, resolved, how many alerts).
          api<{ incidents: IncidentSummary[] }>(`/api/channels/${encodeURIComponent(channelId)}/incidents?status=all&limit=200`, token)
            .then(({ incidents: list }) => setIncidents(Object.fromEntries(list.map((i) => [i.id, i]))))
            .catch(() => {});
          break;
        case "incident":
          setIncidents((prev) => ({ ...prev, [f.incident.id]: f.incident }));
          break;
        case "message":
          clearTyping(f.message.userName);
          setMessages((prev) => {
            const i = prev.findIndex((m) => m.id === f.message.id);
            if (i === -1) return [...prev, f.message];
            const next = prev.slice();
            next[i] = f.message; // final AI message replaces its streaming placeholder
            return next;
          });
          break;
        case "ai_start":
          setMessages((prev) => prev.some((m) => m.id === f.id) ? prev : [
            ...prev,
            {
              id: f.id,
              channelId,
              userId: f.userId ?? "ai",
              userName: f.userName,
              text: "",
              attachment: null,
              createdAt: f.createdAt,
              streaming: true,
            },
          ]);
          break;
        case "ai_delta":
          setMessages((prev) => prev.map((m) => (m.id === f.id ? { ...m, text: m.text + f.text } : m)));
          break;
        case "typing":
          clearTimeout(typingTimers.current.get(f.userName));
          typingTimers.current.set(
            f.userName,
            setTimeout(() => clearTyping(f.userName), 3000),
          );
          setTyping([...typingTimers.current.keys()]);
          break;
        case "ack":
          setMessages((prev) => prev.map((m) => (m.id === f.id ? { ...m, ack: f.ack } : m)));
          break;
        case "presence":
          setOnline(f.online.map((u) => u.userName));
          break;
      }
    };

    const scheduleRetry = () => {
      if (closedOnPurpose) return;
      clearTimeout(retry);
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
    };

    let attempt = 0;
    const connect = async () => {
      const mine = ++attempt;
      let url: string;
      try {
        url = await socketUrl(channelId, token); // asks the server for a one-minute ticket
      } catch {
        if (mine === attempt) scheduleRetry();
        return;
      }
      if (closedOnPurpose || mine !== attempt) return; // a newer connect() started while we waited
      const ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => {
        if (wsRef.current !== ws) return ws.close(); // superseded while it was connecting
        delay = 1000;
        setConnected(true);
      };
      // Android can still deliver frames on a socket we already replaced; only the current one counts,
      // otherwise every frame (e.g. an AI reply starting) shows up twice.
      ws.onmessage = (e) => {
        if (wsRef.current === ws) handle(JSON.parse(e.data as string) as ServerFrame);
      };
      ws.onclose = (e) => {
        setConnected(false);
        if (closedOnPurpose || wsRef.current !== ws) return;
        if (e.code === 4003) return; // removed from the workspace: don't keep reconnecting
        scheduleRetry();
      };
    };
    connect();

    // Mobile OSes kill sockets in the background; reconnect when the app comes back.
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active" && wsRef.current?.readyState !== WebSocket.OPEN) {
        clearTimeout(retry);
        wsRef.current?.close();
        connect();
      }
    });

    return () => {
      closedOnPurpose = true;
      clearTimeout(retry);
      sub.remove();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [channelId, token]);

  const send = useCallback((text: string, attachment: Attachment | null = null) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "send", text, attachment }));
    return true;
  }, []);

  const lastTyping = useRef(0);
  const sendTyping = useCallback(() => {
    if (Date.now() - lastTyping.current < 2000) return;
    lastTyping.current = Date.now();
    wsRef.current?.readyState === WebSocket.OPEN && wsRef.current.send(JSON.stringify({ type: "typing" }));
  }, []);

  /** Optimistic local update after an Acknowledge tap; the server broadcast confirms it. */
  const markAcked = useCallback((id: string, ack: UiMessage["ack"]) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? { ...m, ack } : m)));
  }, []);

  return { messages, online, typing, connected, send, sendTyping, markAcked, incidents };
}
