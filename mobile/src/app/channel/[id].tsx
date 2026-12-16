import * as DocumentPicker from "expo-document-picker";
import { useLocalSearchParams, useNavigation, type ErrorBoundaryProps } from "expo-router";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Modal,
  FlatList,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import {
  acknowledgeAlert,
  api,
  fileLink,
  fileSource,
  type AckInfo,
  type Attachment,
  type Channel,
  type IncidentSummary,
  type Severity,
} from "../../lib/api";
import { useSession } from "../../lib/session";
import { Markdown, MentionNames } from "../../lib/markdown";
import { colorFor, initials, useTheme, type Theme } from "../../lib/theme";
import { useChannel, type UiMessage } from "../../lib/useChannel";

/** If something in the channel can't be shown, offer a retry instead of crashing the whole app. */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const t = useTheme();
  return (
    <View style={[styles.empty, { backgroundColor: t.bg }]}>
      <Text style={{ color: t.text, fontSize: 17, fontWeight: "700" }}>This channel couldn't be shown</Text>
      <Text style={{ color: t.muted, textAlign: "center" }}>{error.message}</Text>
      <Pressable onPress={retry} style={[styles.closeButton, { borderColor: t.border, paddingHorizontal: 24 }]}>
        <Text style={{ color: t.text, fontWeight: "600" }}>Try again</Text>
      </Pressable>
    </View>
  );
}

export default function ChatScreen() {
  const t = useTheme();
  const nav = useNavigation();
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => setKeyboardOpen(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboardOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  const { token } = useSession();
  const params = useLocalSearchParams<{ id: string; name?: string; kind?: Channel["kind"] }>();
  // The id comes from the route, which a link from anywhere can set: only accept a real channel id, so
  // "../auth/logout" can't turn the API calls below into other requests.
  const channelId = /^[\w-]{1,64}$/.test(params.id ?? "") ? params.id : "invalid";
  // The name passed by the channel list shows at once; the server's name replaces it once loaded.
  const [title, setTitle] = useState(params.name ? (params.kind === "dm" ? params.name : `# ${params.name}`) : "");
  const { messages, online, typing, connected, send, sendTyping, markAcked, incidents } = useChannel(channelId, token);
  const [text, setText] = useState("");
  const [pending, setPending] = useState<Attachment | null>(null);
  const [uploading, setUploading] = useState(false);

  // The channel's name, and member names so "@Mia Chen" is highlighted as one mention. The channel says
  // which workspace it's in (it may not be the one selected, when opened from a notification).
  const [names, setNames] = useState<string[]>([]);
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  useEffect(() => {
    if (!token) return;
    let live = true;
    api<{ channel: Channel & { workspaceId: string } }>(`/api/channels/${channelId}`, token)
      .then(({ channel: c }) => {
        if (live) {
          setWorkspaceId(c.workspaceId);
          setTitle(c.kind === "dm" ? c.name : `# ${c.name}`);
        }
        return api<{ members: { name: string }[] }>(`/api/workspaces/${c.workspaceId}/members`, token);
      })
      .then(({ members }) => live && setNames(members.map((m) => m.name)))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [token, channelId]);

  useLayoutEffect(() => {
    nav.setOptions({
      headerTitle: () => (
        <View>
          <Text style={{ color: "#fff", fontWeight: "700", fontSize: 17 }}>{title}</Text>
          <Text style={{ color: "rgba(255,255,255,.7)", fontSize: 12 }}>
            {connected ? (online.length ? `${online.length} online` : "Connected") : "Connecting…"}
          </Text>
        </View>
      ),
    });
  }, [nav, title, connected, online.length]);

  const pickFile = async () => {
    if (!token) return;
    const res = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
    if (res.canceled) return;
    const asset = res.assets[0];
    setUploading(true);
    try {
      const form = new FormData();
      // React Native's FormData accepts { uri, name, type } for files.
      form.append("file", { uri: asset.uri, name: asset.name, type: asset.mimeType ?? "application/octet-stream" } as unknown as Blob);
      const { attachment } = await api<{ attachment: Attachment }>(`/api/channels/${channelId}/files`, token, { body: form });
      setPending(attachment);
    } catch (e) {
      Alert.alert("Upload failed", (e as Error).message);
    } finally {
      setUploading(false);
    }
  };

  const submit = () => {
    const body = text.trim();
    if (!body && !pending) return;
    if (send(body, pending)) {
      setText("");
      setPending(null);
    }
  };

  // Tapping a person's avatar or name shows their profile: name, role, email and when they joined.
  const [profile, setProfile] = useState<Profile | null>(null);
  const showProfile = useCallback(
    (userId: string) => {
      if (!token || !workspaceId) return;
      api<{ profile: Profile }>(`/api/workspaces/${workspaceId}/members/${encodeURIComponent(userId)}`, token)
        .then(({ profile: p }) => setProfile(p))
        .catch((e) => Alert.alert("Couldn't load the profile", (e as Error).message));
    },
    [token, workspaceId],
  );

  // Inverted list keeps the newest message at the bottom and handles keyboard/scroll naturally.
  const data = useMemo(() => [...messages].reverse(), [messages]);

  return (
    <MentionNames.Provider value={names}>
      <KeyboardAvoidingView
        style={{ flex: 1, backgroundColor: t.bg }}
        // Android draws edge-to-edge, so the window no longer shrinks for the keyboard: pad on both platforms.
        behavior="padding"
        keyboardVerticalOffset={headerHeight}
      >
        {!connected && messages.length > 0 && (
          <View style={[styles.banner, { backgroundColor: t.mention }]}>
            <ActivityIndicator size="small" color={t.mentionText} />
            <Text style={{ color: t.mentionText, fontWeight: "600", fontSize: 13 }}>Reconnecting…</Text>
          </View>
        )}
        {!connected && messages.length === 0 ? (
          <ActivityIndicator style={{ flex: 1 }} />
        ) : messages.length === 0 ? (
          // Outside the inverted list: Android draws inverted lists flipped on both axes on some versions,
          // so flipping this back inside the list left the text mirrored.
          <View style={styles.empty}>
            <View style={[styles.emptyIcon, { backgroundColor: t.accentSoft }]}>
              <Text style={{ color: t.accent, fontSize: 26, fontWeight: "800" }}>#</Text>
            </View>
            <Text style={{ color: t.text, fontSize: 17, fontWeight: "700" }}>No messages yet</Text>
            <Text style={{ color: t.muted, textAlign: "center", lineHeight: 20 }}>
              Say hello, or mention @ai, @gemini or @llama to ask an AI teammate.
            </Text>
          </View>
        ) : (
          <FlatList
            inverted
            data={data}
            keyExtractor={(m) => m.id}
            renderItem={({ item, index }) => {
              const prev = data[index + 1];
              const newDay = !prev || dayKey(prev.createdAt) !== dayKey(item.createdAt);
              const cont = !newDay && continues(prev, item);
              return (
                <View>
                  {newDay && <DayDivider at={item.createdAt} t={t} />}
                  <MessageRow
                    m={item}
                    t={t}
                    token={token!}
                    onAcked={markAcked}
                    onProfile={showProfile}
                    cont={cont}
                    incident={item.alert?.incidentId ? incidents[item.alert.incidentId] : undefined}
                  />
                </View>
              );
            }}
            contentContainerStyle={{ paddingVertical: 8, flexGrow: 1 }}
            keyboardDismissMode="interactive"
          />
        )}
        <Text style={[styles.typing, { color: t.muted }]}>
          {typing.length ? `${typing.join(", ")} ${typing.length > 1 ? "are" : "is"} typing…` : " "}
        </Text>
        {pending && (
          <View style={[styles.pending, { backgroundColor: t.card }]}>
            <Text style={{ color: t.muted, fontWeight: "700" }}>FILE</Text>
            <Text style={{ color: t.text, flex: 1 }} numberOfLines={1}>{pending.name}</Text>
            <Pressable onPress={() => setPending(null)} hitSlop={10} accessibilityLabel="Remove attachment">
              <Text style={{ color: t.muted, fontSize: 16 }}>✕</Text>
            </Pressable>
          </View>
        )}
        <View style={[styles.composer, { borderColor: t.border, backgroundColor: t.bgSoft, marginBottom: keyboardOpen ? 8 : Math.max(insets.bottom, 8) }]}>
          <Pressable
            onPress={pickFile}
            disabled={uploading}
            hitSlop={8}
            accessibilityLabel="Attach a file"
            style={[styles.round, { backgroundColor: t.card }]}
          >
            {uploading ? <ActivityIndicator size="small" color={t.accent} /> : <Text style={{ color: t.muted, fontSize: 22, lineHeight: 24 }}>+</Text>}
          </Pressable>
          <TextInput
            style={[styles.input, { color: t.text }]}
            placeholder={title ? `Message ${title}` : "Message"}
            placeholderTextColor={t.muted}
            value={text}
            onChangeText={(v) => {
              setText(v);
              sendTyping();
            }}
            multiline
          />
          <Pressable
            onPress={submit}
            disabled={!text.trim() && !pending}
            accessibilityLabel="Send"
            style={({ pressed }) => [styles.round, { backgroundColor: text.trim() || pending ? t.accent : t.card, opacity: pressed ? 0.7 : 1 }]}
          >
            <Text style={{ color: text.trim() || pending ? t.onAccent : t.faint, fontSize: 18, fontWeight: "800", lineHeight: 20 }}>↑</Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
      <ProfileModal profile={profile} t={t} onClose={() => setProfile(null)} />
    </MentionNames.Provider>
  );
}

const SEVERITY_KEYS: Record<Severity, keyof Theme> = { critical: "critical", warning: "warning", info: "info", resolved: "resolved" };
const SEVERITY_LABEL: Record<Severity, string> = { critical: "Critical", warning: "Warning", info: "Info", resolved: "Resolved" };

const dayKey = (at: number) => new Date(at).toDateString();
function dayLabel(at: number): string {
  const d = new Date(at);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", ...(d.getFullYear() !== today.getFullYear() && { year: "numeric" }) });
}
const GROUP_MS = 5 * 60_000;
/** A message continues the previous one (no avatar or name) when the same person sent both within five minutes. */
function continues(prev: UiMessage | undefined, m: UiMessage): boolean {
  return !!prev && !prev.alert && !m.alert && prev.userId === m.userId && m.userId !== "system" && m.createdAt - prev.createdAt < GROUP_MS;
}

function DayDivider({ at, t }: { at: number; t: Theme }) {
  return (
    <View style={styles.day}>
      <View style={[styles.dayLine, { backgroundColor: t.border }]} />
      <Text style={[styles.dayText, { color: t.muted, borderColor: t.border, backgroundColor: t.bg }]}>{dayLabel(at)}</Text>
      <View style={[styles.dayLine, { backgroundColor: t.border }]} />
    </View>
  );
}

type OnAcked = (id: string, ack: AckInfo) => void;

const INCIDENT_STATUS: Record<string, string> = { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };

const AlertRow = memo(function AlertRow({
  m,
  t,
  token,
  onAcked,
  incident,
}: {
  m: UiMessage;
  t: Theme;
  token: string;
  onAcked: OnAcked;
  incident?: IncidentSummary;
}) {
  const severity = SEVERITY_KEYS[m.alert!.severity] ? m.alert!.severity : "info";
  const sev = { color: t[SEVERITY_KEYS[severity]] as string, label: SEVERITY_LABEL[severity] };
  const [busy, setBusy] = useState(false);
  const ackable = m.alert!.severity === "critical" || m.alert!.severity === "warning";
  const ack = async () => {
    setBusy(true);
    try {
      const r = await acknowledgeAlert(token, m.channelId, m.id);
      onAcked(m.id, r.ack);
    } catch (err) {
      Alert.alert("Couldn't acknowledge", err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={[styles.alert, { borderColor: t.border, backgroundColor: t.bg }]}>
      <View style={[styles.alertStripe, { backgroundColor: sev.color }]} />
      <View style={{ flex: 1, padding: 12, gap: 4 }}>
        <View style={styles.meta}>
          <View style={[styles.badge, { backgroundColor: sev.color }]}>
            <Text style={[styles.badgeText, { color: t.onSeverity }]}>{sev.label.toUpperCase()}</Text>
          </View>
          <Text style={{ color: t.muted, fontSize: 12, flexShrink: 1 }} numberOfLines={1}>
            {m.userName} · {new Date(m.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
          </Text>
        </View>
        <Text style={{ color: t.text, fontWeight: "700", fontSize: 16 }} selectable>
          {m.alert!.title}
        </Text>
        {!!m.text && (
          <Text style={{ color: t.muted, fontSize: 14, lineHeight: 20 }} selectable>
            {m.text}
          </Text>
        )}
        {ackable &&
          (m.ack ? (
            <Text style={{ color: t.ok, fontWeight: "600", fontSize: 13, marginTop: 4 }}>
              ✓ {m.ack.by.startsWith("resolved ") ? `R${m.ack.by.slice(1)}` : `Acknowledged by ${m.ack.by}`} ·{" "}
              {new Date(m.ack.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
            </Text>
          ) : (
            <Pressable
              onPress={ack}
              disabled={busy}
              style={({ pressed }) => [styles.ackBtn, { borderColor: sev.color, opacity: pressed || busy ? 0.6 : 1 }]}
            >
              <Text style={{ color: sev.color, fontWeight: "700" }}>{busy ? "Acknowledging…" : "Acknowledge"}</Text>
            </Pressable>
          ))}
        {ackable && incident && <IncidentBar incident={incident} t={t} token={token} />}
      </View>
    </View>
  );
});

/** Incident status under an alert card, with Resolve. */
function IncidentBar({ incident, t, token }: { incident: IncidentSummary; t: Theme; token: string }) {
  const [busy, setBusy] = useState(false);
  const color = incident.status === "resolved" ? t.ok : incident.status === "acknowledged" ? t.warning : t.critical;
  const resolve = () =>
    Alert.alert("Resolve this incident?", "This stops its reminders and tells the channel.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Resolve",
        onPress: async () => {
          setBusy(true);
          try {
            await api(`/api/incidents/${encodeURIComponent(incident.id)}/resolve`, token, { method: "POST", json: {} });
          } catch (err) {
            Alert.alert("Couldn't resolve", err instanceof Error ? err.message : String(err));
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  // A ready-to-paste prompt for a coding agent; the share sheet lets you copy it or send it to your laptop.
  const brief = async () => {
    try {
      const r = await api<{ brief: string }>(`/api/incidents/${encodeURIComponent(incident.id)}/brief`, token);
      await Share.share({ message: r.brief, title: `Agent brief: ${incident.title}` });
    } catch (err) {
      Alert.alert("Couldn't get the brief", err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <View style={[styles.incidentBar, { borderColor: t.border }]}>
      <Text style={{ color, fontWeight: "700", fontSize: 13 }}>{INCIDENT_STATUS[incident.status] ?? incident.status}</Text>
      {incident.alertCount > 1 && <Text style={{ color: t.muted, fontSize: 13 }}>{incident.alertCount} alerts</Text>}
      <View style={{ flex: 1 }} />
      <Pressable onPress={brief} hitSlop={8} style={({ pressed }) => ({ opacity: pressed ? 0.5 : 1 })}>
        <Text style={{ color: t.accent, fontWeight: "600", fontSize: 13 }}>Agent brief</Text>
      </Pressable>
      {incident.status !== "resolved" && (
        <Pressable onPress={resolve} disabled={busy} hitSlop={8} style={({ pressed }) => ({ opacity: pressed || busy ? 0.5 : 1 })}>
          <Text style={{ color: t.accent, fontWeight: "600", fontSize: 13 }}>{busy ? "Resolving…" : "Resolve"}</Text>
        </Pressable>
      )}
    </View>
  );
}

// Avatar colour per AI teammate: Claude (@ai/@claude), Gemini (@gemini), Workers AI (@llama).
const AI_COLORS: Record<string, string> = { ai: "#6b4fbb", "ai:gemini": "#1a73e8", "ai:llama": "#f38020" };

type Profile = { id: string; name: string; role: "owner" | "admin" | "member"; joinedAt: number; email?: string };
const ROLE_LABEL: Record<Profile["role"], string> = { owner: "Owner", admin: "Admin", member: "Member" };

function ProfileModal({ profile, t, onClose }: { profile: Profile | null; t: Theme; onClose: () => void }) {
  const p = profile;
  return (
    <Modal visible={!!p} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        {p && (
          <Pressable style={[styles.sheet, { backgroundColor: t.bg }]} onPress={() => {}}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
              <View style={[styles.avatar, styles.avatarLarge, { backgroundColor: colorFor(p.name) }]}>
                <Text style={[styles.avatarText, { fontSize: 22 }]}>{initials(p.name)}</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: t.text, fontSize: 19, fontWeight: "700" }}>{p.name}</Text>
                <Text style={{ color: t.muted, fontSize: 13 }}>{ROLE_LABEL[p.role] ?? p.role}</Text>
              </View>
            </View>
            {!!p.email && (
              <View style={styles.profileField}>
                <Text style={{ color: t.muted, fontSize: 12 }}>Email</Text>
                <Text
                  selectable
                  style={{ color: t.accent, fontSize: 15 }}
                  onPress={() => Linking.openURL(`mailto:${p.email}`).catch(() => {})}
                >
                  {p.email}
                </Text>
              </View>
            )}
            <View style={styles.profileField}>
              <Text style={{ color: t.muted, fontSize: 12 }}>Member since</Text>
              <Text style={{ color: t.text, fontSize: 15 }}>
                {new Date(p.joinedAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" })}
              </Text>
            </View>
            <Pressable style={[styles.closeButton, { borderColor: t.border }]} onPress={onClose}>
              <Text style={{ color: t.text, fontWeight: "600" }}>Close</Text>
            </Pressable>
          </Pressable>
        )}
      </Pressable>
    </Modal>
  );
}

const MessageRow = memo(function MessageRow({
  m,
  t,
  token,
  onAcked,
  onProfile,
  cont,
  incident,
}: {
  m: UiMessage;
  t: Theme;
  token: string;
  onAcked: OnAcked;
  onProfile: (userId: string) => void;
  cont: boolean;
  incident?: IncidentSummary;
}) {
  if (m.alert) return <AlertRow m={m} t={t} token={token} onAcked={onAcked} incident={incident} />;
  const isAI = m.userId === "ai" || m.userId.startsWith("ai:");
  if (m.userId === "system") {
    // A private notice from the server (e.g. "AI limit reached"); only you see it and it isn't saved.
    return (
      <View style={[styles.notice, { backgroundColor: t.accentSoft }]}>
        <Text style={{ color: t.accent, fontSize: 12, fontWeight: "600", marginBottom: 2 }}>Only you can see this</Text>
        <Text style={{ color: t.text, fontSize: 15 }}>{m.text}</Text>
      </View>
    );
  }
  const openAttachment = async (a: Attachment) => {
    try {
      await Linking.openURL(await fileLink(a.key, token)); // two-minute link to just this file
    } catch (e) {
      Alert.alert("Couldn't open the file", (e as Error).message);
    }
  };
  const time = new Date(m.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  // People have a profile; AI teammates and integrations (bot:...) don't.
  const isPerson = !isAI && !m.userId.startsWith("bot:");
  const openProfile = isPerson ? () => onProfile(m.userId) : undefined;
  return (
    <View style={[styles.row, cont && styles.rowCont]}>
      {cont ? (
        <View style={styles.gutter} />
      ) : (
        <Pressable
          onPress={openProfile}
          disabled={!isPerson}
          accessibilityRole={isPerson ? "button" : undefined}
          accessibilityLabel={isPerson ? `${m.userName}'s profile` : undefined}
          hitSlop={4}
          style={[styles.avatar, { backgroundColor: isAI ? (AI_COLORS[m.userId] ?? AI_COLORS.ai) : colorFor(m.userName) }]}
        >
          <Text style={styles.avatarText}>{isAI ? "✦" : initials(m.userName)}</Text>
        </Pressable>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        {!cont && (
          <View style={styles.meta}>
            <Text style={{ color: t.text, fontWeight: "700", fontSize: 15 }} onPress={openProfile}>
              {m.userName}
            </Text>
            {isAI && (
              <View style={[styles.tag, { backgroundColor: t.ai, borderColor: t.aiBorder }]}>
                <Text style={{ color: t.muted, fontSize: 10, fontWeight: "700" }}>AI</Text>
              </View>
            )}
            <Text style={{ color: t.faint, fontSize: 12 }}>{time}</Text>
          </View>
        )}
        {m.streaming && !m.text ? (
          <Text style={{ color: t.muted, fontStyle: "italic", fontSize: 15 }}>thinking…</Text>
        ) : (
          !!m.text && <Markdown text={m.text} t={t} trailing={m.streaming ? "▍" : undefined} />
        )}
        {m.attachment && (
          <Pressable onPress={() => openAttachment(m.attachment!)} style={[styles.file, { borderColor: t.border, backgroundColor: t.bgSoft }]}>
            {PREVIEW_IMAGE_TYPES.test(m.attachment.contentType) ? (
              <Image source={fileSource(m.attachment.key, token)} style={styles.image} resizeMode="cover" />
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                <View style={[styles.fileIcon, { backgroundColor: t.accentSoft }]}>
                  <Text style={{ color: t.accent, fontWeight: "800", fontSize: 11 }}>
                    {(m.attachment.name.split(".").pop() ?? "file").slice(0, 4).toUpperCase()}
                  </Text>
                </View>
                <View style={{ flexShrink: 1 }}>
                  <Text style={{ color: t.text, fontWeight: "600" }} numberOfLines={1}>{m.attachment.name}</Text>
                  <Text style={{ color: t.muted, fontSize: 12 }}>{formatSize(m.attachment.size)}</Text>
                </View>
              </View>
            )}
          </Pressable>
        )}
      </View>
    </View>
  );
});

// Must match INLINE_FILE_TYPES in worker/src/index.ts: the server sends every other type as a
// download, so it can't be shown as an image (SVG, HEIC, ...).
const PREVIEW_IMAGE_TYPES = /^image\/(png|jpeg|gif|webp)(;|$)/;

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", gap: 10, paddingHorizontal: 16, paddingTop: 10, paddingBottom: 2 },
  rowCont: { paddingTop: 2 },
  gutter: { width: 36 },
  notice: { marginHorizontal: 16, marginVertical: 6, padding: 10, borderRadius: 10 },
  alert: { flexDirection: "row", marginHorizontal: 12, marginVertical: 6, borderRadius: 12, borderWidth: 1, overflow: "hidden" },
  alertStripe: { width: 4 },
  ackBtn: { alignSelf: "flex-start", marginTop: 6, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 8, borderWidth: 1.5 },
  incidentBar: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 8, paddingTop: 8, borderTopWidth: StyleSheet.hairlineWidth },
  badge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 5 },
  badgeText: { fontSize: 10, fontWeight: "800", letterSpacing: 0.5 },
  tag: { paddingHorizontal: 5, borderRadius: 4, borderWidth: 1 },
  avatar: { width: 36, height: 36, borderRadius: 10, alignItems: "center", justifyContent: "center" },
  avatarText: { color: "#fff", fontWeight: "700", fontSize: 14 },
  avatarLarge: { width: 56, height: 56, borderRadius: 14 },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.45)", justifyContent: "center", padding: 24 },
  sheet: { borderRadius: 16, padding: 20, gap: 4 },
  profileField: { marginTop: 14, gap: 2 },
  closeButton: { marginTop: 20, borderWidth: 1, borderRadius: 10, paddingVertical: 10, alignItems: "center" },
  meta: { flexDirection: "row", gap: 8, alignItems: "center", marginBottom: 2 },
  file: { marginTop: 6, borderWidth: 1, borderRadius: 10, padding: 8, alignSelf: "flex-start", maxWidth: "100%" },
  fileIcon: { width: 38, height: 38, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  image: { width: 220, height: 160, borderRadius: 6 },
  day: { flexDirection: "row", alignItems: "center", paddingHorizontal: 16, marginTop: 14, marginBottom: 4 },
  dayLine: { flex: 1, height: StyleSheet.hairlineWidth },
  dayText: { fontSize: 12, fontWeight: "600", paddingHorizontal: 10, paddingVertical: 3, borderWidth: 1, borderRadius: 999 },
  empty: { flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 32 },
  emptyIcon: { width: 56, height: 56, borderRadius: 16, alignItems: "center", justifyContent: "center", marginBottom: 4 },
  banner: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 6 },
  typing: { fontSize: 12, paddingHorizontal: 16, height: 18 },
  pending: { flexDirection: "row", alignItems: "center", gap: 8, marginHorizontal: 12, padding: 10, borderRadius: 10, marginBottom: 6 },
  composer: { flexDirection: "row", alignItems: "flex-end", gap: 8, marginHorizontal: 12, padding: 6, borderWidth: 1, borderRadius: 22 },
  input: { flex: 1, fontSize: 16, maxHeight: 120, paddingVertical: 7, paddingHorizontal: 4 },
  round: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
});
