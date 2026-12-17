import { useId, useState } from "react";
import { isMobile } from "../../shared/api/api";
import { MAX_BLOCKED_TAGS, MAX_TAG_LENGTH, normalizeTag, useContentPreferences } from "../../shared/model/contentPreferences";
import { Button, Form, Input } from "../../shared/ui/ios/controls";
import { LocalSearchInput } from "../../shared/ui/LocalSearchInput";
import { ConfirmDialog, Toggle } from "../../shared/ui/ui";
import { IClose, IFilter, ITag } from "../../shared/ui/icons";
import "../../styles/content-preferences.css";
import { tr } from "../../shared/i18n";

export default function ContentPreferencesSettings() {
  const { preferences, storageError, blockTags, unblockTag, setPaused, setHideUntagged, clearBlockedTags, isTagBlocked } = useContentPreferences();
  const [value, setValue] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [clearConfirm, setClearConfirm] = useState(false);
  const errorId = useId();
  const enabled = !preferences.paused;
  const tags = preferences.blockedTags.filter(tag => normalizeTag(tag).includes(normalizeTag(query)));
  const add = () => {
    const tag = value.trim().replace(/\s+/g, " ");
    setMessage("");
    if (!tag) { setError(tr("content.enterTheFullTagNameTo")); return; }
    if (tag.length > MAX_TAG_LENGTH) { setError(tr("content.tagsCanBeAtMostCharacters", MAX_TAG_LENGTH)); return; }
    if (isTagBlocked(tag)) { setError(tr("content.thisTagIsAlreadyInYour")); return; }
    if (preferences.blockedTags.length >= MAX_BLOCKED_TAGS) { setError(tr("content.upToTagsAllowedRemoveUnused", MAX_BLOCKED_TAGS)); return; }
    blockTags([tag]); setValue(""); setError(""); setMessage(tr("content.blockedTagsWithValue", tag));
  };
  return <>
    <div className="ios-settings-row">
      <span className="ios-setting-icon" aria-hidden="true"><IFilter size={16} /></span>
      <div className="flex-1 min-w-0">
        <h3 className="text-[14px] text-on">{tr("content.contentFiltering")}</h3>
        <p className="text-[12px] text-mut">{enabled ? tr("content.automaticallyHideContentMatching") : tr("content.offShowingAllContentWhileKeeping")}</p>
      </div>
      <Toggle desktop label={tr("content.contentFiltering")} on={enabled} onChange={on => setPaused(!on)} />
    </div>
    <div className={`ios-settings-row transition-opacity ${enabled ? "" : "opacity-50"}`}>
      <span className="ios-setting-icon" aria-hidden="true"><ITag size={16} /></span>
      <div className="flex-1 min-w-0">
        <h3 className="text-[14px] text-on">{tr("content.hideUntaggedVideos")}</h3>
        <p className="text-[12px] text-mut">{tr("content.alsoHideItemsWithoutTags")}</p>
      </div>
      <Toggle desktop label={tr("content.hideUntaggedVideos")} disabled={!enabled} on={preferences.hideUntagged} onChange={setHideUntagged} />
    </div>
    <div className="content-preferences-settings">
      <Form className="space-y-2" onSubmit={event => { event.preventDefault(); add(); }}>
        <label className="block text-[13px] font-semibold text-on" htmlFor={`${errorId}-add`}>{tr("content.addBlockedTag")}</label>
        <div className={isMobile ? "flex flex-wrap gap-2" : "flex items-stretch gap-2"}>
          <Input id={`${errorId}-add`} aria-label={tr("content.addBlockedTag")} value={value} onChange={event => { setValue(event.target.value); setError(""); }}
            placeholder={tr("content.enterFullTagNameEG")} autoComplete="off" maxLength={MAX_TAG_LENGTH} aria-invalid={!!error} aria-describedby={error ? errorId : undefined}
            className={isMobile ? "flex-1 w-full min-w-[160px]" : "flex-1 min-w-[160px] !min-h-[38px]"} />
          <Button type="submit" variant="primary" className={isMobile ? "min-h-11 px-4 rounded-(--r-ctl)" : "min-h-[38px] px-5 shrink-0 rounded-(--r-ctl) text-[13.5px] font-semibold"}>{tr("content.blockTagAction")}</Button>
        </div>
        {error && <p id={errorId} role="alert" className="text-[13px] text-danger break-words">{error}</p>}
      </Form>
      <div className="content-preference-library">
        <div className="content-preference-library-heading">
          <h3 className="text-[13px] font-semibold text-on">{tr("content.blockedTagWithValue", preferences.blockedTags.length)}</h3>
          {preferences.blockedTags.length > 0 && (
            <Button className={isMobile ? "min-h-11 px-3 text-danger" : "min-h-9 px-3 text-[13px] font-medium text-danger"} onClick={() => setClearConfirm(true)}>{tr("content.clearTags")}</Button>
          )}
        </div>
        {preferences.blockedTags.length >= 8 && (
          <LocalSearchInput ariaLabel={tr("content.searchBlockedTags")} placeholder={tr("content.filterByTagName")} clearLabel={tr("common.clearSearch")} value={query} onChange={setQuery} />
        )}
        {tags.length > 0 ? (
          <ul aria-label={tr("content.blockedTags")} className="content-preference-tag-list" tabIndex={0}>
            {tags.map(tag => <li key={normalizeTag(tag)}>
              <span className="text-[13px] text-on break-words min-w-0">{tag}</span>
              <Button aria-label={tr("content.unblock", tag)} onClick={() => { unblockTag(tag); setMessage(tr("content.unblocked", tag)); }}><IClose size={16} /></Button>
            </li>)}
          </ul>
        ) : (
          <p className="text-[13px] text-mut">
            {preferences.blockedTags.length
              ? tr("content.noMatchingBlockedTags")
              : isMobile
                ? tr("content.noBlockedTagsYetYouCan")
                : `${tr("settings.noBlockedTags")} · ${tr("content.desktopTagHint")}`}
          </p>
        )}
      </div>
      {message && <p role="status" aria-live="polite" className="text-[13px] text-primary break-words">{message}</p>}
      {storageError && <div role="alert" className="rounded-(--r-md) bg-s3 p-3 text-[13px] text-danger">
        <p>{storageError}</p><Button className="mt-2 min-h-11 px-3 text-on" onClick={() => setPaused(preferences.paused)}>{tr("content.retrySave")}</Button>
      </div>}
      <p className="text-[12px] text-mut leading-relaxed">{tr("content.matchesFullTagsLocallyOnlyFavorites")}</p>
      <ConfirmDialog
        open={clearConfirm}
        onClose={() => setClearConfirm(false)}
        title={tr("content.clearBlockedTags")}
        body={tr("content.clearAllBlockedTags", preferences.blockedTags.length)}
        confirmLabel={tr("common.clearAll")}
        danger
        onConfirm={() => {
          clearBlockedTags();
          setQuery("");
          setMessage(tr("content.clearedAllBlockedTags"));
          setClearConfirm(false);
        }}
      />
    </div>
  </>;
}
