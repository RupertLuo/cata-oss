import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import type {
  CompanySearchResource,
  FollowCompaniesRequest,
} from "../../../../local-backend/selected-channel/followed-companies/contracts";
import { toAppFailure, type AppFailure } from "../../../../local-backend/app-failure";
import { recordFailure } from "../../../../platform/error-diagnostics";
import { CatalystDrawer } from "../../../../ui/components/drawer/CatalystDrawer";
import { CatalystRadioGroup } from "../../../../ui/components/form/CatalystRadioGroup";
import { CatalystTextarea } from "../../../../ui/components/form/CatalystTextarea";
import { ErrorNotice } from "../../../../ui/patterns/error-notice/ErrorNotice";

const SKIP = "__skip__";

export function FollowedCompaniesAddDrawer({
  confirm,
  onClose,
  open,
  search,
  searchFailure = null,
  confirmFailure = null,
}: {
  confirm(request: FollowCompaniesRequest): Promise<unknown> | unknown;
  onClose(): void;
  open: boolean;
  search(lines: string[]): Promise<CompanySearchResource>;
  searchFailure?: AppFailure | null;
  confirmFailure?: AppFailure | null;
}) {
  const [input, setInput] = useState("");
  const [result, setResult] = useState<CompanySearchResource | null>(null);
  const [decisions, setDecisions] = useState<Record<string, string>>({});
  const [searching, setSearching] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localFailure, setLocalFailure] = useState<{
    lane: "search" | "confirm";
    failure: AppFailure;
  } | null>(null);
  const inputRevisionRef = useRef(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (open) return;
    inputRevisionRef.current += 1;
    setInput("");
    setResult(null);
    setDecisions({});
    setSearching(false);
    setConfirming(false);
    setError(null);
    setLocalFailure(null);
  }, [open]);
  if (!open) return null;

  const lines = parseLines(input);
  const searchCompanies = async () => {
    if (lines.length === 0) {
      setError("请输入至少一家企业。");
      return;
    }
    if (lines.length > 200) {
      setError("一次最多搜索 200 家企业。");
      return;
    }
    const inputRevision = inputRevisionRef.current;
    setSearching(true);
    setError(null);
    setLocalFailure(null);
    try {
      const resource = await search(lines);
      if (inputRevision !== inputRevisionRef.current) return;
      setResult(resource);
      setDecisions({});
    } catch (cause) {
      recordFailure("followed-companies.search", cause);
      if (inputRevision === inputRevisionRef.current) {
        setLocalFailure({
          lane: "search",
          failure: toAppFailure(cause, FOLLOWED_SEARCH_FAILURE),
        });
      }
    } finally {
      setSearching(false);
    }
  };
  const allDecided = result !== null
    && result.groups.every((group) => decisions[group.queryId] !== undefined);
  const submit = async () => {
    if (!result || !allDecided) return;
    setConfirming(true);
    setError(null);
    setLocalFailure(null);
    const request: FollowCompaniesRequest = {
      searchSessionId: result.searchSessionId,
      selections: result.groups.flatMap((group, index, groups) => {
        if (groups.findIndex((item) => item.queryId === group.queryId) !== index) return [];
        const candidateId = decisions[group.queryId];
        return candidateId === SKIP ? [] : [{ queryId: group.queryId, candidateId }];
      }),
    };
    try {
      await confirm(request);
      onClose();
    } catch (cause) {
      recordFailure("followed-companies.confirm", cause);
      setLocalFailure({
        lane: "confirm",
        failure: toAppFailure(cause, FOLLOWED_CONFIRM_FAILURE),
      });
    } finally {
      setConfirming(false);
    }
  };
  return (
    <CatalystDrawer.Root
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !searching && !confirming) onClose();
      }}
      open={open}
    >
      <CatalystDrawer.Portal>
        <CatalystDrawer.Backdrop className="followed-companies-drawer-backdrop" />
        <CatalystDrawer.Viewport className="followed-companies-drawer-viewport">
          <CatalystDrawer.Popup className="followed-companies-drawer" initialFocus={inputRef}>
            <header className="followed-companies-drawer-header">
              <div>
                <CatalystDrawer.Title>添加关注企业</CatalystDrawer.Title>
                <CatalystDrawer.Description>
                  每行输入一个企业名称或统一社会信用代码，逐项确认后加入关注。
                </CatalystDrawer.Description>
              </div>
              <button aria-label="关闭添加关注企业" disabled={searching || confirming} onClick={onClose} type="button">
                <X aria-hidden="true" size={18} />
              </button>
            </header>
            <div className="followed-companies-drawer-body">
              <label className="followed-companies-batch-input">
                <span>企业名称或统一社会信用代码</span>
                <CatalystTextarea
                  aria-label="企业名称或统一社会信用代码"
                  onChange={(event) => {
                    inputRevisionRef.current += 1;
                    setInput(event.currentTarget.value);
                    setResult(null);
                    setDecisions({});
                    setError(null);
                    setLocalFailure(null);
                  }}
                  placeholder="例如：&#10;深圳市腾讯计算机系统有限公司&#10;阿里巴巴"
                  ref={inputRef}
                  rows={8}
                  value={input}
                />
                <small>{Math.min(lines.length, 200)} / 200</small>
              </label>
              <button
                className="primary-button followed-companies-search-button"
                disabled={searching || confirming}
                onClick={() => void searchCompanies()}
                type="button"
              >{searching ? "搜索中…" : "搜索企业"}</button>
              {result ? (
                <div className="followed-companies-candidate-groups">
                  {result.groups.map((group, occurrenceIndex) => (
                    <fieldset
                      aria-label={`${group.originalQuery}的候选企业`}
                      key={`${group.queryId}:${occurrenceIndex}`}
                    >
                      <legend>{group.originalQuery}</legend>
                      {group.candidates.length === 0 ? <p>未找到候选企业</p> : null}
                      <CatalystRadioGroup.Root
                        name={`${group.queryId}:${occurrenceIndex}`}
                        onValueChange={(candidateId) => setDecisions((current) => ({
                          ...current,
                          [group.queryId]: candidateId,
                        }))}
                        value={decisions[group.queryId] ?? ""}
                      >
                        {group.candidates.map((candidate) => (
                          <label className="followed-companies-candidate" key={candidate.candidateId}>
                            <CatalystRadioGroup.Radio value={candidate.candidateId}>
                              <CatalystRadioGroup.Indicator />
                            </CatalystRadioGroup.Radio>
                            <span>
                              <strong>{candidate.name}</strong>
                              <small>
                                {candidate.status} · {candidate.region} · {candidate.unifiedSocialCreditCode ?? "确认后获取"}
                              </small>
                              <small>
                                法定代表人 {candidate.legalRepresentative} · {candidate.registeredCapital} · {candidate.establishedOn}
                              </small>
                            </span>
                          </label>
                        ))}
                        <label className="followed-companies-candidate is-skip">
                          <CatalystRadioGroup.Radio value={SKIP}>
                            <CatalystRadioGroup.Indicator />
                          </CatalystRadioGroup.Radio>
                          <span>跳过</span>
                        </label>
                      </CatalystRadioGroup.Root>
                    </fieldset>
                  ))}
                </div>
              ) : null}
              {error ? <p className="followed-companies-drawer-error" role="alert">{error}</p> : null}
              {searchFailure ?? (localFailure?.lane === "search" ? localFailure.failure : null) ? (
                <ErrorNotice
                  compact
                  context="企业搜索失败"
                  failure={(searchFailure ?? localFailure?.failure)!}
                />
              ) : null}
              {confirmFailure ?? (localFailure?.lane === "confirm" ? localFailure.failure : null) ? (
                <ErrorNotice
                  compact
                  context={(confirmFailure ?? localFailure?.failure)?.code === "followed_companies_candidate_expired"
                    ? "候选已过期，请重新搜索"
                    : "关注企业保存失败"}
                  failure={(confirmFailure ?? localFailure?.failure)!}
                />
              ) : null}
            </div>
            <footer>
              <button className="secondary-button" disabled={searching || confirming} onClick={onClose} type="button">取消</button>
              <button
                className="primary-button"
                disabled={!allDecided || searching || confirming}
                onClick={() => void submit()}
                type="button"
              >{confirming ? "核验并保存中…" : "确认关注"}</button>
            </footer>
          </CatalystDrawer.Popup>
        </CatalystDrawer.Viewport>
      </CatalystDrawer.Portal>
    </CatalystDrawer.Root>
  );
}

const FOLLOWED_SEARCH_FAILURE: AppFailure = {
  action: "请检查企查查登录状态后重试。",
  code: "followed_companies_search_failed",
  diagnostic: null,
  message: "企业搜索未完成。",
  retryable: true,
  status: null,
};

const FOLLOWED_CONFIRM_FAILURE: AppFailure = {
  action: "请重新搜索后重试。",
  code: "followed_companies_confirm_failed",
  diagnostic: null,
  message: "关注企业未保存。",
  retryable: true,
  status: null,
};

function parseLines(input: string): string[] {
  return input.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}
