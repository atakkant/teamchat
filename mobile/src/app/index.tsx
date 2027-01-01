import { router, useFocusEffect, useNavigation } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { api, inviteCode, type Channel, type User, type Workspace } from "../lib/api";
import { useSession } from "../lib/session";
import { colorFor, initials, useTheme, type Theme } from "../lib/theme";

type Row = (Channel & { browse?: boolean }) | (User & { person: true });

export default function Channels() {
  const t = useTheme();
  const nav = useNavigation();
  const { ready, token, user, signOut, workspaceId, setWorkspaceId, acceptInvite } = useSession();
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [current, setCurrent] = useState<Workspace | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [browse, setBrowse] = useState<Channel[]>([]);
  const [people, setPeople] = useState<User[]>([]);
  const [loading, setLoading] = useState(false);
  const [picker, setPicker] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);

  useEffect(() => {
    if (ready && !token) router.replace("/login");
  }, [ready, token]);

  useLayoutEffect(() => {
    nav.setOptions({
      // Tap the title to switch workspace or join another one.
      headerTitle: () => (
        <Pressable onPress={() => setPicker(true)} hitSlop={10}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <View style={[styles.wsMark, { backgroundColor: t.accent }]}>
              <Text style={{ color: "#fff", fontWeight: "800" }}>{initials(current?.name ?? "TeamChat")}</Text>
            </View>
            <View>
              <Text style={{ color: "#fff", fontWeight: "700", fontSize: 17 }}>{current?.name ?? "TeamChat"} ⌄</Text>
              {current && <Text style={{ color: "rgba(255,255,255,.65)", fontSize: 12 }}>{roleLabel(current.role)}</Text>}
            </View>
          </View>
        </Pressable>
      ),
      headerRight: () => (
        <Pressable
          accessibilityLabel="Account"
          hitSlop={8}
          onPress={() =>
            Alert.alert(user?.name ?? "Account", user?.email, [
              { text: "Cancel", style: "cancel" },
              { text: "Change password", onPress: () => setChangingPassword(true) },
              { text: "Sign out", style: "destructive", onPress: signOut },
            ])
          }
          style={[styles.me, { backgroundColor: colorFor(user?.name ?? "") }]}
        >
          <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>{initials(user?.name ?? "")}</Text>
        </Pressable>
      ),
    });
  }, [nav, user, signOut, current, t]);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    try {
      const { workspaces: list } = await api<{ workspaces: Workspace[] }>("/api/workspaces", token);
      setWorkspaces(list);
      const ws = list.find((w) => w.id === workspaceId) ?? list[0] ?? null;
      setCurrent(ws);
      if (!ws) {
        setChannels([]);
        setBrowse([]);
        setPeople([]);
        return;
      }
      if (ws.id !== workspaceId) setWorkspaceId(ws.id);
      const q = `?workspace=${encodeURIComponent(ws.id)}`;
      const [c, u] = await Promise.all([
        api<{ channels: Channel[]; browse: Channel[] }>(`/api/channels${q}`, token),
        api<{ users: User[] }>(`/api/users${q}`, token),
      ]);
      setChannels(c.channels);
      setBrowse(c.browse);
      const dmNames = new Set(c.channels.filter((ch) => ch.kind === "dm").map((ch) => ch.name));
      setPeople(u.users.filter((p) => p.id !== user?.id && !dmNames.has(p.name)));
    } catch (e) {
      Alert.alert("Couldn't load channels", (e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [token, user?.id, workspaceId, setWorkspaceId]);

  useFocusEffect(
    useCallback(() => {
      load();
    }, [load]),
  );

  const open = async (row: Row) => {
    if (!token) return;
    try {
      if ("person" in row) {
        const { channel } = await api<{ channel: Channel }>("/api/dms", token, { json: { userId: row.id, workspaceId: current?.id } });
        return router.push({ pathname: "/channel/[id]", params: { id: channel.id, name: channel.name, kind: "dm" } });
      }
      if (row.browse) await api(`/api/channels/${row.id}/join`, token, { method: "POST" });
      router.push({ pathname: "/channel/[id]", params: { id: row.id, name: row.name, kind: row.kind } });
    } catch (e) {
      Alert.alert("Error", (e as Error).message);
    }
  };

  if (!ready || !token) return <ActivityIndicator style={{ flex: 1 }} />;

  const sections: { title: string; data: Row[] }[] = [
    { title: "Channels", data: channels.filter((c) => c.kind !== "dm") },
    { title: "Direct messages", data: channels.filter((c) => c.kind === "dm") },
    { title: "Browse channels", data: browse.map((c) => ({ ...c, browse: true })) },
    { title: "Start a conversation", data: people.map((p) => ({ ...p, person: true as const })) },
  ].filter((s) => s.data.length);

  return (
    <>
      <SectionList
        sections={sections}
        keyExtractor={(r) => r.id}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
        renderSectionHeader={({ section }) => (
          <Text style={[styles.section, { color: t.faint, backgroundColor: t.bg }]}>{section.title}</Text>
        )}
        renderItem={({ item }) => <ChannelRow item={item} t={t} onPress={() => open(item)} />}
        ListEmptyComponent={
          !loading && !current ? (
            <View style={{ alignItems: "center", padding: 32, gap: 8 }}>
              <Text style={{ color: t.text, fontSize: 17, fontWeight: "700" }}>No workspace yet</Text>
              <Text style={{ color: t.muted, textAlign: "center", lineHeight: 20 }}>
                Tap the title above and paste an invite link to join one.
              </Text>
            </View>
          ) : undefined
        }
        ListFooterComponent={<View style={{ height: 40 }} />}
      />
      <WorkspacePicker
        visible={picker}
        workspaces={workspaces}
        currentId={current?.id ?? null}
        onClose={() => setPicker(false)}
        onPick={(id) => {
          setPicker(false);
          setWorkspaceId(id);
        }}
        onJoin={async (code) => {
          const ws = await acceptInvite(code);
          setPicker(false);
          Alert.alert("Joined", `You're now in ${ws.name}.`);
        }}
      />
      <ChangePassword visible={changingPassword} token={token} onClose={() => setChangingPassword(false)} />
    </>
  );
}

const roleLabel = (r: string) => r[0].toUpperCase() + r.slice(1);

function ChannelRow({ item, t, onPress }: { item: Row; t: Theme; onPress: () => void }) {
  const person = "person" in item;
  const dm = !person && item.kind === "dm";
  const browse = !person && !!item.browse;
  const alerts = !person && !dm && item.notify === "all";
  return (
    <Pressable
      onPress={onPress}
      android_ripple={{ color: t.card }}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? t.card : t.bg }]}
    >
      {person || dm ? (
        <View style={[styles.tile, { backgroundColor: colorFor(item.name), opacity: person ? 0.75 : 1 }]}>
          <Text style={{ color: "#fff", fontWeight: "700", fontSize: 13 }}>{initials(item.name)}</Text>
        </View>
      ) : (
        <View style={[styles.tile, { backgroundColor: alerts ? t.accentSoft : t.card }]}>
          <Text style={{ color: alerts ? t.accent : t.muted, fontWeight: "800", fontSize: item.kind === "private" ? 14 : 17 }}>
            {item.kind === "private" ? "🔒" : "#"}
          </Text>
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[styles.rowText, { color: browse || person ? t.muted : t.text }]} numberOfLines={1}>
          {item.name}
        </Text>
        {(alerts || browse || person) && (
          <Text style={{ color: t.faint, fontSize: 12 }} numberOfLines={1}>
            {person ? "Start a conversation" : browse ? "Tap to join" : "Alerts · notifies everyone"}
          </Text>
        )}
      </View>
      <Text style={{ color: t.faint, fontSize: 20 }}>{browse || person ? "+" : "›"}</Text>
    </Pressable>
  );
}

/** Change your password. The server signs out every other session, so whoever knew the old one is out. */
function ChangePassword({ visible, token, onClose }: { visible: boolean; token: string | null; onClose: () => void }) {
  const t = useTheme();
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const close = () => {
    setCurrent("");
    setPassword("");
    setConfirm("");
    setError("");
    onClose();
  };

  const submit = async () => {
    if (!token || busy) return;
    if (password.length < 8) return setError("The new password must be at least 8 characters.");
    if (password !== confirm) return setError("The new passwords don't match.");
    setBusy(true);
    setError("");
    try {
      const { revoked } = await api<{ revoked: number }>("/api/auth/password", token, { json: { current, password } });
      close();
      Alert.alert(
        "Password changed",
        revoked ? `Signed out ${revoked} other session${revoked === 1 ? "" : "s"}.` : "You're still signed in on this device.",
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void, autoComplete: "current-password" | "new-password") => (
    <>
      <Text style={{ color: t.muted, marginTop: 12, marginBottom: 6 }}>{label}</Text>
      <TextInput
        style={[styles.input, { borderColor: t.border, color: t.text, backgroundColor: t.bgSoft }]}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete={autoComplete}
        value={value}
        onChangeText={set}
        onSubmitEditing={submit}
      />
    </>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <Pressable style={styles.backdrop} onPress={close}>
          <Pressable style={[styles.sheet, { backgroundColor: t.bg }]} onPress={() => {}}>
            <Text style={[styles.sheetTitle, { color: t.text }]}>Change password</Text>
            <Text style={{ color: t.muted }}>Your other devices will be signed out.</Text>
            {field("Current password", current, setCurrent, "current-password")}
            {field("New password (at least 8 characters)", password, setPassword, "new-password")}
            {field("New password again", confirm, setConfirm, "new-password")}
            {!!error && <Text style={{ color: t.error, marginTop: 8 }}>{error}</Text>}
            <Pressable style={[styles.button, { backgroundColor: t.accent, opacity: busy ? 0.6 : 1, marginTop: 16 }]} onPress={submit} disabled={busy}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={{ color: "#fff", fontWeight: "700" }}>Change password</Text>}
            </Pressable>
            <Pressable style={{ alignItems: "center", padding: 12 }} onPress={close}>
              <Text style={{ color: t.muted, fontWeight: "600" }}>Cancel</Text>
            </Pressable>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

function WorkspacePicker(props: {
  visible: boolean;
  workspaces: Workspace[];
  currentId: string | null;
  onClose: () => void;
  onPick: (id: string) => void;
  onJoin: (code: string) => Promise<void>;
}) {
  const t = useTheme();
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const join = async () => {
    if (!link.trim()) return;
    setBusy(true);
    setError("");
    try {
      await props.onJoin(inviteCode(link));
      setLink("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal visible={props.visible} transparent animationType="fade" onRequestClose={props.onClose}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        <Pressable style={styles.backdrop} onPress={props.onClose}>
          <Pressable style={[styles.sheet, { backgroundColor: t.bg }]} onPress={() => {}}>
            <Text style={[styles.sheetTitle, { color: t.text }]}>Workspaces</Text>
            <ScrollView style={{ maxHeight: 300 }}>
              {props.workspaces.map((w) => (
                <Pressable
                  key={w.id}
                  onPress={() => props.onPick(w.id)}
                  style={[styles.wsRow, { backgroundColor: w.id === props.currentId ? t.accentSoft : t.bg }]}
                >
                  <View style={[styles.tile, { backgroundColor: t.accent }]}>
                    <Text style={{ color: "#fff", fontWeight: "800", fontSize: 13 }}>{initials(w.name)}</Text>
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: t.text, fontSize: 16, fontWeight: "600" }}>{w.name}</Text>
                    <Text style={{ color: t.muted, fontSize: 12 }}>{roleLabel(w.role)}</Text>
                  </View>
                  {w.id === props.currentId && <Text style={{ color: t.accent, fontWeight: "800" }}>✓</Text>}
                </Pressable>
              ))}
            </ScrollView>
            <Text style={{ color: t.muted, marginTop: 16, marginBottom: 6 }}>Join another workspace</Text>
            <TextInput
              style={[styles.input, { borderColor: t.border, color: t.text, backgroundColor: t.bgSoft }]}
              placeholder="Paste an invite link or code"
              placeholderTextColor={t.muted}
              autoCapitalize="none"
              autoCorrect={false}
              value={link}
              onChangeText={setLink}
              onSubmitEditing={join}
            />
            {!!error && <Text style={{ color: t.error, marginTop: 6 }}>{error}</Text>}
            <Pressable style={[styles.button, { backgroundColor: t.accent, opacity: busy ? 0.6 : 1 }]} onPress={join} disabled={busy}>
              {busy ? <ActivityIndicator color="#fff" /> : <Text style={{ color: "#fff", fontWeight: "700" }}>Join</Text>}
            </Pressable>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  section: { paddingHorizontal: 16, paddingTop: 20, paddingBottom: 6, fontSize: 12, fontWeight: "700", letterSpacing: 0.6, textTransform: "uppercase" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  rowText: { fontSize: 16, fontWeight: "500" },
  tile: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  wsMark: { width: 32, height: 32, borderRadius: 9, alignItems: "center", justifyContent: "center" },
  me: { width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.5)", justifyContent: "center", padding: 20 },
  sheet: { borderRadius: 16, padding: 18 },
  sheetTitle: { fontSize: 18, fontWeight: "700", marginBottom: 10 },
  wsRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 10, paddingHorizontal: 10, borderRadius: 10 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, fontSize: 15 },
  button: { borderRadius: 10, padding: 13, alignItems: "center", marginTop: 10 },
});
