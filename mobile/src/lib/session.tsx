import * as SecureStore from "expo-secure-store";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api, getServer, setServer, setUnauthorizedHandler, type User, type Workspace } from "./api";
import { registerForPush, unregisterPush } from "./push";

interface Session {
  ready: boolean;
  token: string | null;
  user: User | null;
  /** The workspace whose channels are shown. */
  workspaceId: string | null;
  setWorkspaceId: (id: string) => void;
  /** The server signed in to (or last used), e.g. https://chat.example.com */
  server: string;
  /** Resolves to how many recovery codes are left if one was just used, otherwise undefined. */
  signIn: (
    mode: "login" | "signup",
    server: string,
    fields: { email: string; password: string; name?: string; invite?: string; code?: string },
  ) => Promise<number | undefined>;
  signOut: () => Promise<void>;
  /** Joins another workspace with an invite code (for people who already have an account). */
  acceptInvite: (code: string) => Promise<Workspace>;
}

const SessionContext = createContext<Session | null>(null);
const TOKEN_KEY = "teamchat.token";
const USER_KEY = "teamchat.user";
const WORKSPACE_KEY = "teamchat.workspace";
const SERVER_KEY = "teamchat.server";

export function SessionProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [pushToken, setPushToken] = useState<string | null>(null);
  const [workspaceId, setWorkspaceIdState] = useState<string | null>(null);
  const [server, setServerState] = useState(getServer());

  const setWorkspaceId = useCallback((id: string) => {
    setWorkspaceIdState(id);
    SecureStore.setItemAsync(WORKSPACE_KEY, id).catch(() => {});
  }, []);

  // Restore the saved session on launch.
  useEffect(() => {
    (async () => {
      const [t, u, w, s] = await Promise.all([
        SecureStore.getItemAsync(TOKEN_KEY),
        SecureStore.getItemAsync(USER_KEY),
        SecureStore.getItemAsync(WORKSPACE_KEY),
        SecureStore.getItemAsync(SERVER_KEY),
      ]);
      if (s) {
        setServer(s);
        setServerState(getServer());
      }
      // Tokens from before revocable sessions (JWTs) no longer work: sign in again.
      if (t?.startsWith("tc_") && u) {
        setToken(t);
        setUser(JSON.parse(u) as User);
        setWorkspaceIdState(w);
      }
      setReady(true);
    })();
  }, []);

  // Register this device for push whenever someone is signed in.
  useEffect(() => {
    if (!token) return;
    registerForPush(token)
      .then(setPushToken)
      .catch((err) => console.warn("Push registration failed", err));
  }, [token]);

  const signIn = useCallback<Session["signIn"]>(async (mode, url, fields) => {
    setServer(url);
    setServerState(getServer());
    await SecureStore.setItemAsync(SERVER_KEY, getServer());
    const data = await api<{ token: string; user: User; recoveryCodesLeft?: number }>(`/api/auth/${mode}`, null, { json: fields });
    await SecureStore.setItemAsync(TOKEN_KEY, data.token);
    await SecureStore.setItemAsync(USER_KEY, JSON.stringify(data.user));
    setUser(data.user);
    setToken(data.token);
    return data.recoveryCodesLeft;
  }, []);

  const clearLocal = useCallback(async () => {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
    await SecureStore.deleteItemAsync(USER_KEY);
    setPushToken(null);
    setUser(null);
    setToken(null);
  }, []);

  const signOut = useCallback(async () => {
    if (token) {
      if (pushToken) await unregisterPush(token, pushToken);
      // Revoke the session on the server, so the token is useless even if it was copied.
      await api("/api/auth/logout", token, { method: "POST" }).catch(() => {});
    }
    await clearLocal();
  }, [token, pushToken, clearLocal]);

  // If the server says the session is gone (signed out from another device, expired, removed
  // from the team), drop it here too so the app goes back to the sign-in screen.
  useEffect(() => {
    setUnauthorizedHandler(() => {
      clearLocal();
    });
    return () => setUnauthorizedHandler(null);
  }, [clearLocal]);

  const acceptInvite = useCallback<Session["acceptInvite"]>(
    async (code) => {
      const { workspace } = await api<{ workspace: Workspace }>("/api/invites/accept", token, { json: { invite: code } });
      setWorkspaceId(workspace.id);
      return workspace;
    },
    [token, setWorkspaceId],
  );

  return (
    <SessionContext.Provider value={{ ready, token, user, server, workspaceId, setWorkspaceId, signIn, signOut, acceptInvite }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useSession must be used inside <SessionProvider>");
  return s;
}
