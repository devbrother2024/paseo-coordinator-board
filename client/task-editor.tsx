import { Modal } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { ScrollView, Text, TextInput, View } from "react-native";
import type { SessionRow } from "../shared/contract";
import type { PullRequestItem } from "../shared/prs";
import {
  parsePullInput,
  type SaveBoardTaskResult,
  type SaveTaskError,
  type SaveTaskInput,
  type TaskRecord,
} from "../shared/tasks";
import { pullKey } from "../shared/tracked-decisions";
import { WORK_STATUS_LIST_ORDER, WORK_STATUS_META, type WorkStatus } from "../shared/work-status";
import { AutoGrowInput } from "./auto-grow-input";
import { Button, type Theme } from "./controls";
import { useBoardLanguage } from "./language";
import { eligibleParentTasks, hasChildTasks, saveTaskErrorText, type TaskDraft } from "./task-items";

type PullLinkDraft = { repo: string; number: number };
type SessionLinkDraft = { sessionId: string; serverId?: string };

type Props = {
  task?: TaskRecord;
  draft?: TaskDraft;
  allTasks: readonly TaskRecord[];
  projects: readonly { id: string; title: string }[];
  sessions: readonly SessionRow[];
  openPulls: readonly PullRequestItem[];
  hostLabel: string;
  theme: Theme;
  onClose: () => void;
  onSave: (input: SaveTaskInput) => Promise<SaveBoardTaskResult>;
};

const wrap = { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 };

export function TaskEditor({
  task,
  draft,
  allTasks,
  projects,
  sessions,
  openPulls,
  hostLabel,
  theme,
  onClose,
  onSave,
}: Props) {
  const { t } = useBoardLanguage();
  const c = theme.colors;
  const isEditing = Boolean(task);
  const isParent = hasChildTasks(allTasks, task?.key);

  const [title, setTitle] = useState(task?.title ?? draft?.title ?? "");
  const [status, setStatus] = useState<WorkStatus>(task?.status ?? draft?.status ?? "queued");
  const [projectId, setProjectId] = useState<string | null>(task ? task.projectId : (draft?.projectId ?? null));
  const [parent, setParent] = useState<string | null>(task ? task.parent : (draft?.parent ?? null));
  const [externalNote, setExternalNote] = useState(task?.externalNote ?? draft?.externalNote ?? "");
  const [description, setDescription] = useState(task?.description ?? draft?.description ?? "");
  const [pulls, setPulls] = useState<PullLinkDraft[]>(
    task
      ? task.links.pulls.map(p => ({ repo: p.repo, number: p.number }))
      : (draft?.pulls ?? []),
  );
  const [linkedSessions, setLinkedSessions] = useState<SessionLinkDraft[]>(
    task
      ? task.links.sessions.map(s => ({ sessionId: s.sessionId, ...(s.serverId ? { serverId: s.serverId } : {}) }))
      : (draft?.sessions ?? []),
  );
  const [pullText, setPullText] = useState("");
  const [pullInputError, setPullInputError] = useState(false);
  const [showPullPicker, setShowPullPicker] = useState(false);
  const [showSessionPicker, setShowSessionPicker] = useState(false);

  const [version, setVersion] = useState(task?.version ?? 0);
  const [conflictRecord, setConflictRecord] = useState<TaskRecord | null>(null);
  const [errorCode, setErrorCode] = useState<SaveTaskError | "host" | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  const liveChanged = Boolean(task && task.version !== version);
  const activeConflict = conflictRecord ?? (liveChanged ? task ?? null : null);

  const parentCandidates = useMemo(
    () => eligibleParentTasks(allTasks, task?.key),
    [allTasks, task?.key],
  );

  const availableOpenPulls = useMemo(() => {
    const linked = new Set(pulls.map(p => pullKey(p.repo, p.number)));
    const seen = new Set<string>();
    return openPulls.filter(pr => {
      const pKey = pullKey(pr.repo, pr.number);
      if (linked.has(pKey) || seen.has(pKey)) return false;
      seen.add(pKey);
      return true;
    });
  }, [openPulls, pulls]);

  const availableSessions = useMemo(() => {
    const linked = new Set(linkedSessions.map(s => JSON.stringify([s.serverId ?? "", s.sessionId])));
    return sessions.filter(s => !linked.has(JSON.stringify([s.serverId ?? "", s.id])));
  }, [sessions, linkedSessions]);

  function addManualPull() {
    const parsed = parsePullInput(pullText);
    if (!parsed) {
      setPullInputError(true);
      return;
    }
    setPullInputError(false);
    const pKey = pullKey(parsed.repo, parsed.number);
    if (!pulls.some(p => pullKey(p.repo, p.number) === pKey)) {
      setPulls(prev => [...prev, parsed]);
    }
    setPullText("");
  }

  function reloadFrom(latest: TaskRecord) {
    setTitle(latest.title);
    setStatus(latest.status);
    setProjectId(latest.projectId);
    setParent(latest.parent);
    setExternalNote(latest.externalNote);
    setDescription(latest.description);
    setPulls(latest.links.pulls.map(p => ({ repo: p.repo, number: p.number })));
    setLinkedSessions(latest.links.sessions.map(s => ({ sessionId: s.sessionId, ...(s.serverId ? { serverId: s.serverId } : {}) })));
    setVersion(latest.version);
    setConflictRecord(null);
    setErrorCode(null);
  }

  async function submit() {
    if (submitting.current || activeConflict || !title.trim()) return;
    submitting.current = true;
    setBusy(true);
    setErrorCode(null);
    try {
      const linksPatch = {
        pulls: isParent ? [] : pulls.map(p => ({ repo: p.repo, number: p.number, by: "person" as const })),
        sessions: linkedSessions.map(s => ({
          sessionId: s.sessionId,
          ...(s.serverId ? { serverId: s.serverId } : {}),
          role: "worker" as const,
          by: "person" as const,
        })),
      };
      const input: SaveTaskInput = task
        ? {
            key: task.key,
            expectedVersion: version,
            title: title.trim(),
            externalNote: externalNote.trim(),
            description,
            ...(isParent ? {} : { status }),
            projectId,
            parent: isParent ? null : parent,
            links: linksPatch,
          }
        : {
            title: title.trim(),
            externalNote: externalNote.trim(),
            description,
            status,
            projectId,
            parent,
            links: linksPatch,
          };
      const result = await onSave(input);
      if (result.ok) {
        onClose();
      } else if (result.error === "conflict" && result.current) {
        setConflictRecord(result.current);
        setErrorCode("conflict");
      } else {
        setErrorCode(result.error);
      }
    } catch {
      setErrorCode("host");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function sessionDisplay(link: SessionLinkDraft) {
    const match = sessions.find(s => s.id === link.sessionId && (link.serverId ? s.serverId === link.serverId : !s.serverId));
    if (!match) return link.sessionId.slice(0, 8);
    return [match.title, match.assignment?.label ?? (match.serverId ? undefined : hostLabel)].filter(Boolean).join(" · ");
  }

  const inputStyle = {
    padding: 10,
    color: c.foreground,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c.surface0,
  };

  return (
    <Modal
      title={isEditing ? t(`작업 편집 · ${task!.key}`, `Edit task · ${task!.key}`) : t("새 작업 만들기", "New task")}
      open
      onOpenChange={open => { if (!open && !submitting.current) onClose(); }}
    >
      <Modal.Content>
        <ScrollView style={{ maxHeight: 540 }} contentContainerStyle={{ gap: 12, paddingBottom: 8 }}>
          <View style={{ gap: 4 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("제목", "Title")}</Text>
            <TextInput
              accessibilityLabel={t("작업 제목", "Task title")}
              maxLength={200}
              editable={!busy}
              value={title}
              onChangeText={setTitle}
              placeholder={t("무엇을 끝내야 하나요?", "What needs to be done?")}
              placeholderTextColor={c.foregroundMuted}
              style={inputStyle}
            />
          </View>

          <View style={{ gap: 5 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("상태", "Status")}</Text>
            <View style={wrap}>
              {WORK_STATUS_LIST_ORDER.map(code => (
                <Button
                  key={code}
                  theme={theme}
                  label={t(...WORK_STATUS_META[code].label)}
                  selected={status === code}
                  disabled={busy || isParent}
                  onPress={() => setStatus(code)}
                />
              ))}
            </View>
            <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
              {isParent
                ? t("하위 작업이 있는 상위 작업의 상태는 하위 작업에서 자동으로 계산됩니다.", "A parent task's status is rolled up automatically from its child tasks.")
                : t(...WORK_STATUS_META[status].description)}
            </Text>
          </View>

          <View style={{ gap: 5 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("프로젝트", "Project")}</Text>
            <View style={wrap}>
              <Button
                theme={theme}
                label={t("공통", "Host-wide")}
                selected={projectId === null}
                disabled={busy}
                onPress={() => setProjectId(null)}
              />
              {projects.map(project => (
                <Button
                  key={project.id}
                  theme={theme}
                  label={project.title}
                  selected={projectId === project.id}
                  disabled={busy}
                  onPress={() => setProjectId(project.id)}
                />
              ))}
            </View>
          </View>

          <View style={{ gap: 5 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("상위 작업", "Parent task")}</Text>
            {isParent ? (
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                {t("이미 하위 작업이 있어 다른 작업의 하위로 넣을 수 없습니다(1단계 제한).", "Already has child tasks and cannot be nested under another task (1-level limit).")}
              </Text>
            ) : parentCandidates.length === 0 ? (
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                {t("상위로 지정할 수 있는 PR 없는 최상위 작업이 없습니다.", "No eligible top-level tasks without linked pull requests.")}
              </Text>
            ) : (
              <View style={wrap}>
                <Button
                  theme={theme}
                  label={t("없음", "None")}
                  selected={parent === null}
                  disabled={busy}
                  onPress={() => setParent(null)}
                />
                {parentCandidates.map(candidate => (
                  <Button
                    key={candidate.key}
                    theme={theme}
                    label={`${candidate.key} · ${candidate.title.slice(0, 28)}`}
                    selected={parent === candidate.key}
                    disabled={busy}
                    onPress={() => setParent(candidate.key)}
                  />
                ))}
              </View>
            )}
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("현재 상태 한 줄 메모", "Status note")}</Text>
            <TextInput
              accessibilityLabel={t("현재 상태 한 줄 메모", "Status note")}
              maxLength={200}
              editable={!busy}
              value={externalNote}
              onChangeText={setExternalNote}
              placeholder={t("목록에 바로 보일 짧은 메모(선택)", "Short note shown directly in the work list (optional)")}
              placeholderTextColor={c.foregroundMuted}
              style={inputStyle}
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("설명", "Description")}</Text>
            <AutoGrowInput
              accessibilityLabel={t("작업 설명", "Task description")}
              multiline
              maxLength={16000}
              editable={!busy}
              value={description}
              onChangeText={setDescription}
              placeholder={t("세부 맥락이나 완료 조건(선택)", "Details or acceptance criteria (optional)")}
              placeholderTextColor={c.foregroundMuted}
              style={{ ...inputStyle, minHeight: 72, textAlignVertical: "top" }}
            />
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("연결된 PR", "Linked pull requests")}</Text>
            {isParent ? (
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
                {t("하위 작업이 있는 상위 작업에는 PR을 연결할 수 없습니다. 하위 작업에 연결해 주세요.", "Parent tasks with subtasks cannot link pull requests. Link them on child tasks.")}
              </Text>
            ) : (
              <>
                {pulls.length > 0 && (
                  <View style={wrap}>
                    {pulls.map(pull => {
                      const pKey = pullKey(pull.repo, pull.number);
                      return (
                        <Button
                          key={pKey}
                          theme={theme}
                          disabled={busy}
                          label={`${pull.repo} #${pull.number} ×`}
                          accessibilityLabel={t(`PR 연결 해제 · ${pull.repo} #${pull.number}`, `Remove PR · ${pull.repo} #${pull.number}`)}
                          onPress={() => setPulls(prev => prev.filter(item => pullKey(item.repo, item.number) !== pKey))}
                        />
                      );
                    })}
                  </View>
                )}
                <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                  <TextInput
                    accessibilityLabel={t("PR 직접 입력", "Add pull request")}
                    editable={!busy}
                    value={pullText}
                    onChangeText={value => { setPullText(value); setPullInputError(false); }}
                    placeholder="owner/repo#12"
                    autoCapitalize="none"
                    autoCorrect={false}
                    placeholderTextColor={c.foregroundMuted}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <Button theme={theme} label={t("PR 추가", "Add PR")} disabled={busy || !pullText.trim()} onPress={addManualPull} />
                </View>
                {pullInputError && (
                  <Text style={{ color: c.statusWarning, fontSize: 12 }}>
                    {t("owner/repo#번호 또는 GitHub PR 주소 형식으로 입력해 주세요.", "Enter owner/repo#number or a GitHub pull request URL.")}
                  </Text>
                )}
                {availableOpenPulls.length > 0 && (
                  <View style={{ gap: 5 }}>
                    <Button
                      theme={theme}
                      label={showPullPicker ? t("열린 PR 목록 닫기", "Hide open pull requests") : t(`열린 PR에서 고르기 (${availableOpenPulls.length})`, `Pick from open PRs (${availableOpenPulls.length})`)}
                      disabled={busy}
                      onPress={() => setShowPullPicker(open => !open)}
                    />
                    {showPullPicker && (
                      <View style={wrap}>
                        {availableOpenPulls.slice(0, 12).map(pr => (
                          <Button
                            key={pullKey(pr.repo, pr.number)}
                            theme={theme}
                            disabled={busy}
                            label={`#${pr.number} · ${pr.title.slice(0, 28)}`}
                            onPress={() => setPulls(prev => [...prev, { repo: pr.repo, number: pr.number }])}
                          />
                        ))}
                      </View>
                    )}
                  </View>
                )}
              </>
            )}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>{t("연결된 세션", "Linked sessions")}</Text>
            {linkedSessions.length > 0 && (
              <View style={wrap}>
                {linkedSessions.map(link => {
                  const sKey = JSON.stringify([link.serverId ?? "", link.sessionId]);
                  return (
                    <Button
                      key={sKey}
                      theme={theme}
                      disabled={busy}
                      label={`${sessionDisplay(link)} ×`}
                      accessibilityLabel={t(`세션 연결 해제 · ${sessionDisplay(link)}`, `Remove session · ${sessionDisplay(link)}`)}
                      onPress={() => setLinkedSessions(prev => prev.filter(item => JSON.stringify([item.serverId ?? "", item.sessionId]) !== sKey))}
                    />
                  );
                })}
              </View>
            )}
            {availableSessions.length > 0 && (
              <View style={{ gap: 5 }}>
                <Button
                  theme={theme}
                  label={showSessionPicker ? t("세션 목록 닫기", "Hide sessions") : t(`세션 연결하기 (${availableSessions.length})`, `Link a session (${availableSessions.length})`)}
                  disabled={busy}
                  onPress={() => setShowSessionPicker(open => !open)}
                />
                {showSessionPicker && (
                  <View style={wrap}>
                    {availableSessions.slice(0, 12).map(session => (
                      <Button
                        key={JSON.stringify([session.serverId ?? "", session.id])}
                        theme={theme}
                        disabled={busy}
                        label={`${session.projectTitle} · ${session.title.slice(0, 26)}`}
                        onPress={() => setLinkedSessions(prev => [
                          ...prev,
                          { sessionId: session.id, ...(session.serverId ? { serverId: session.serverId } : {}) },
                        ])}
                      />
                    ))}
                  </View>
                )}
              </View>
            )}
          </View>

          {activeConflict && (
            <View style={{ gap: 6, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: c.statusWarning, backgroundColor: c.surface0 }}>
              <Text style={{ color: c.statusWarning, fontWeight: "600" }}>
                {t("편집 중에 이 작업이 다른 곳에서 바뀌었습니다. 내 초안은 여기에 남아 있습니다.", "This task changed elsewhere while you were editing. Your draft is preserved here.")}
              </Text>
              <Text style={{ color: c.foreground, fontSize: 13 }}>
                {[t("최신 저장값", "Latest saved"), activeConflict.title, t(...WORK_STATUS_META[activeConflict.status].label), activeConflict.externalNote || null].filter(Boolean).join(" · ")}
              </Text>
              <View style={wrap}>
                <Button
                  theme={theme}
                  label={t("최신 내용 확인 · 내 초안 계속 편집", "Acknowledge latest and keep editing")}
                  onPress={() => { setVersion(activeConflict.version); setConflictRecord(null); setErrorCode(null); }}
                />
                <Button
                  theme={theme}
                  label={t("최신 내용 불러오기", "Reload latest")}
                  onPress={() => reloadFrom(activeConflict)}
                />
              </View>
            </View>
          )}

          {errorCode && errorCode !== "conflict" && (
            <Text accessibilityLiveRegion="polite" style={{ color: c.statusWarning }}>
              {errorCode === "host"
                ? t("호스트에 저장하지 못했습니다. 연결을 확인하고 다시 시도해 주세요.", "Could not save to the host. Check the connection and try again.")
                : t(...saveTaskErrorText(errorCode))}
            </Text>
          )}

          <View style={wrap}>
            <Button
              theme={theme}
              label={busy ? t("저장 중…", "Saving…") : t("저장", "Save")}
              selected
              disabled={busy || Boolean(activeConflict) || !title.trim()}
              onPress={() => void submit()}
            />
            <Button theme={theme} label={t("취소", "Cancel")} disabled={busy} onPress={onClose} />
          </View>
        </ScrollView>
      </Modal.Content>
    </Modal>
  );
}
