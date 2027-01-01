import { router } from "expo-router";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Alert, KeyboardAvoidingView, Pressable, ScrollView, type ScrollViewInstance, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ApiError, DEFAULT_SERVER, inviteCode, normalizeServer, serverFromInvite } from "../lib/api";
import { useSession } from "../lib/session";
import { useTheme } from "../lib/theme";

type FieldName = "server" | "invite" | "name" | "email" | "password" | "code";

/** Room kept under the field being typed in, so the button below it shows too. */
const BELOW_FIELD = 76;

export default function Login() {
  const t = useTheme();
  const { signIn, server: savedServer } = useSession();
  // Which TeamChat server to use. Anyone can run their own, so this is editable.
  const [server, setServerInput] = useState(savedServer || DEFAULT_SERVER);
  const [editServer, setEditServer] = useState(!(savedServer || DEFAULT_SERVER));
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  // Two-step sign-in: the server asks for a code once the password is right.
  const [needCode, setNeedCode] = useState(false);
  const [code, setCode] = useState("");
  const [invite, setInvite] = useState("");
  // Nobody has an account yet: the first one becomes the owner and needs no invite.
  const [firstUser, setFirstUser] = useState(false);
  const [serverError, setServerError] = useState("");
  const base = normalizeServer(server);
  useEffect(() => {
    if (!base) return;
    setServerError("");
    const ctl = new AbortController();
    const timer = setTimeout(() => {
      fetch(`${base}/api/auth/config`, { signal: ctl.signal })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error())))
        .then((c: { signup: string }) => {
          setFirstUser(c.signup === "first-user");
          if (c.signup === "first-user") setMode("signup");
        })
        .catch(() => !ctl.signal.aborted && setServerError("No TeamChat server found at this address"));
    }, 400);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [base]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // A code belongs to one account on one server.
  useEffect(() => {
    setNeedCode(false);
    setCode("");
  }, [base, mode, email]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (!base) throw new Error("Enter your TeamChat server address");
      const recoveryCodesLeft = await signIn(
        mode,
        base,
        mode === "signup"
          ? { name, email, password, ...(firstUser ? {} : { invite: inviteCode(invite) }) }
          : { email, password, ...(needCode ? { code } : {}) },
      );
      router.replace("/");
      if (recoveryCodesLeft !== undefined) {
        Alert.alert(
          "Recovery code used",
          `You have ${recoveryCodesLeft} left.${recoveryCodesLeft < 3 ? " Make new ones in the web app, under Two-step sign-in." : ""}`,
        );
      }
    } catch (e) {
      const asksForCode = e instanceof ApiError && e.twoStep;
      if (asksForCode) {
        setNeedCode(true);
        setCode("");
      }
      // The first time, the field that appears says enough.
      setError(asksForCode && !(needCode && code.trim()) ? "" : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  // Keeps the field being typed in above the keyboard: when the keyboard opens (the scroll view gets
  // shorter), when another field is focused, and when the code field appears.
  const insets = useSafeAreaInsets();
  const scroll = useRef<ScrollViewInstance>(null);
  const view = useRef({ height: 0, content: 0, offset: 0, cardTop: 0 });
  const places = useRef<Partial<Record<FieldName, { y: number; height: number }>>>({});
  const focused = useRef<FieldName | null>(null);
  const reveal = () => {
    const place = focused.current && places.current[focused.current];
    const { height, content, cardTop } = view.current;
    if (!place || !height) return;
    // The position isn't always reported when the keyboard closes and everything fits again.
    const offset = Math.min(view.current.offset, Math.max(0, content - height));
    const top = cardTop + place.y - 12;
    const bottom = cardTop + place.y + place.height + BELOW_FIELD;
    if (bottom > offset + height) scroll.current?.scrollTo({ y: Math.min(bottom - height, top) });
    else if (top < offset) scroll.current?.scrollTo({ y: Math.max(0, top) });
  };
  const field = (name: FieldName, children: ReactNode) => (
    <View
      key={name}
      style={{ gap: 10 }}
      onLayout={(e) => {
        places.current[name] = e.nativeEvent.layout;
        if (focused.current === name) reveal();
      }}
      onFocus={() => {
        focused.current = name;
        reveal();
      }}
    >
      {children}
    </View>
  );

  const input = [styles.input, { borderColor: t.border, color: t.text, backgroundColor: t.bgSoft }];
  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: t.brand }}
      // Android draws edge-to-edge, so the window no longer shrinks for the keyboard: pad on both platforms.
      behavior="padding"
    >
      <ScrollView
        ref={scroll}
        contentContainerStyle={[styles.screen, { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 }]}
        keyboardShouldPersistTaps="handled"
        onLayout={(e) => {
          view.current.height = e.nativeEvent.layout.height;
          reveal();
        }}
        onContentSizeChange={(_width, height) => {
          view.current.content = height;
          reveal();
        }}
        onScroll={(e) => {
          view.current.offset = e.nativeEvent.contentOffset.y;
        }}
        scrollEventThrottle={16}
      >
        <View
          style={[styles.card, { backgroundColor: t.bg }]}
          onLayout={(e) => {
            view.current.cardTop = e.nativeEvent.layout.y;
            reveal();
          }}
        >
          <View style={[styles.mark, { backgroundColor: t.accent }]}>
            <Text style={{ color: "#fff", fontSize: 24, fontWeight: "800" }}>#</Text>
          </View>
          <Text style={[styles.title, { color: t.text }]}>{mode === "login" ? "Welcome back" : "Join TeamChat"}</Text>
          <Text style={{ color: t.muted, marginBottom: 8, lineHeight: 20 }}>
            {mode === "login"
              ? "Sign in to your team"
              : firstUser
                ? "Create the first account. You'll own this TeamChat and invite your team."
                : "Create your account with the invite link you were sent"}
          </Text>
          {editServer ? (
            field(
              "server",
              <TextInput
                style={input}
                placeholder="Server, e.g. chat.example.com"
                placeholderTextColor={t.muted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                value={server}
                onChangeText={setServerInput}
              />,
            )
          ) : (
            <Pressable onPress={() => setEditServer(true)} style={[styles.server, { backgroundColor: t.bgSoft, borderColor: t.border }]}>
              <Text style={{ color: t.muted, fontSize: 13 }}>Server</Text>
              <Text style={{ color: t.text, flex: 1, fontWeight: "600" }} numberOfLines={1}>
                {base.replace(/^https:\/\//, "")}
              </Text>
              <Text style={{ color: t.accent, fontWeight: "600" }}>Change</Text>
            </Pressable>
          )}
          {!!serverError && <Text style={{ color: t.error, fontSize: 13 }}>{serverError}</Text>}
          {mode === "signup" &&
            !firstUser &&
            field(
              "invite",
              <TextInput
                style={input}
                placeholder="Invite link or code"
                placeholderTextColor={t.muted}
                autoCapitalize="none"
                autoCorrect={false}
                value={invite}
                onChangeText={(v) => {
                  setInvite(v);
                  // A pasted invite link also tells us which server it's for.
                  const fromLink = serverFromInvite(v);
                  if (fromLink) setServerInput(fromLink);
                }}
              />,
            )}
          {mode === "signup" &&
            field("name", <TextInput style={input} placeholder="Name" placeholderTextColor={t.muted} value={name} onChangeText={setName} />)}
          {field(
            "email",
            <TextInput
              style={input}
              placeholder="Email"
              placeholderTextColor={t.muted}
              autoCapitalize="none"
              keyboardType="email-address"
              autoComplete="email"
              value={email}
              onChangeText={setEmail}
            />,
          )}
          {field(
            "password",
            <TextInput
              style={input}
              placeholder="Password (8+ characters)"
              placeholderTextColor={t.muted}
              secureTextEntry
              value={password}
              onChangeText={setPassword}
              onSubmitEditing={submit}
            />,
          )}
          {needCode &&
            field(
              "code",
              <>
                <Text style={{ color: t.text, fontSize: 14 }}>Code from your authenticator app</Text>
                <TextInput
                  style={input}
                  placeholder="6 digits, or a recovery code"
                  placeholderTextColor={t.muted}
                  accessibilityLabel="Code from your authenticator app"
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="one-time-code"
                  maxLength={24}
                  value={code}
                  onChangeText={setCode}
                  onSubmitEditing={submit}
                />
              </>,
            )}
          {!!error && <Text style={{ color: t.error }}>{error}</Text>}
          <Pressable
            style={({ pressed }) => [styles.button, { backgroundColor: t.accent, opacity: pressed || busy ? 0.75 : 1 }]}
            onPress={submit}
            disabled={busy}
          >
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>{mode === "login" ? "Sign in" : "Create account"}</Text>}
          </Pressable>
          <Pressable onPress={() => setMode(mode === "login" ? "signup" : "login")}>
            <Text style={{ color: t.accent, textAlign: "center", padding: 8 }}>
              {mode === "login" ? "Have an invite? Create an account" : "Have an account? Sign in"}
            </Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flexGrow: 1, justifyContent: "center", padding: 16 },
  card: { borderRadius: 18, padding: 22, gap: 10 },
  server: { flexDirection: "row", alignItems: "center", gap: 10, borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 },
  mark: { width: 48, height: 48, borderRadius: 14, alignItems: "center", justifyContent: "center", marginBottom: 4 },
  title: { fontSize: 24, fontWeight: "800" },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 16 },
  button: { borderRadius: 10, padding: 14, alignItems: "center", marginTop: 4 },
  buttonText: { color: "#fff", fontWeight: "700", fontSize: 16 },
});
