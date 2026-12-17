import { useEffect, useId, useState } from "react";
import { isMobile } from "../api/api";
import { MAX_BLOCKED_TAGS, MAX_TAG_LENGTH, normalizeTag, useContentPreferences } from "../model/contentPreferences";
import { ICheck } from "./icons";
import { Button } from "./ios/controls";
import { DialogHeader, Modal, Sheet } from "./ui";
import "../../styles/content-preferences.css";
import { tr } from "../i18n";

export function TagBlockMenu({ open, tags, initialSelected, onClose, onSettings }: {
  open: boolean; tags: readonly string[]; initialSelected?: readonly string[]; onClose: () => void; onSettings?: () => void;
}) {
  const { preferences, revision, storageError, blockTags, isTagBlocked } = useContentPreferences();
  const [submittedAt, setSubmittedAt] = useState<number | null>(null);
  const selectionId = useId();
  const optionsId = useId();
  const [selected, setSelected] = useState<string[]>([]);
  const [expanded, setExpanded] = useState(false);
  const names = tags.map(tag => typeof tag === "string" ? tag.trim().replace(/\s+/g, " ") : "");
  const options = names.filter((tag, index) => tag
    && names.findIndex(value => normalizeTag(value) === normalizeTag(tag)) === index);
  const identity = options.join("\u0000");
  const initialKey = (initialSelected ?? []).map(normalizeTag).join("\u0000");
  useEffect(() => {
    const requested = new Set((initialSelected ?? []).map(normalizeTag));
    setSelected(open ? options.filter(tag => requested.has(normalizeTag(tag)) && !isTagBlocked(tag)) : []);
    setSubmittedAt(null);
    setExpanded(false);
  }, [open, identity, initialKey]);
  useEffect(() => {
    if (submittedAt === null || revision <= submittedAt) return;
    setSubmittedAt(null);
    if (!storageError) onClose();
  }, [submittedAt, revision, storageError, onClose]);
  const capacity = Math.max(0, MAX_BLOCKED_TAGS - preferences.blockedTags.length);
  const validSelected = selected.filter(tag => !isTagBlocked(tag) && tag.trim().length <= MAX_TAG_LENGTH).slice(0, capacity);
  const visibleOptions = expanded ? options : options.slice(0, 4);
  const content = <div className="content-tag-menu" data-sheet-body="" data-expanded={expanded}>
    <DialogHeader
      title={tr("posts.notInterested")}
      onClose={onClose}
      closeLabel={tr("shared.closeNotInterested")}
      className={isMobile ? "content-tag-menu-header" : undefined}
    />
    <div className="content-tag-menu-body" data-tag-menu-scroll>
      {preferences.paused && <p role="status" className="content-preference-note mb-2">{tr("shared.blockingIsPausedChangesAreSaved")}</p>}
      {options.length ? <div id={optionsId} className="content-tag-options" role="group" aria-label={tr("shared.selectTagsToBlock2")}>
        {visibleOptions.map(tag => {
          const blocked = isTagBlocked(tag), tooLong = tag.trim().length > MAX_TAG_LENGTH;
          const checked = selected.includes(tag), label = `${tag}${blocked ? tr("shared.blocked") : tooLong ? tr("shared.tagTooLong") : ""}`;
          return <Button key={normalizeTag(tag)} aria-label={label} disabled={blocked || tooLong || (!checked && validSelected.length >= capacity)} aria-pressed={checked || blocked}
            className="content-tag-option" data-selected={checked} data-blocked={blocked}
            onClick={() => setSelected(previous => previous.includes(tag) ? previous.filter(value => value !== tag) : [...previous, tag])}>
            <span className="content-tag-option-mark" aria-hidden="true">{(checked || blocked) && <ICheck size={13} />}</span>
            <span>{label}</span>
          </Button>;
        })}
      </div> : <div className="content-preference-empty"><p className="font-semibold text-on">{tr("shared.noSelectableTags")}</p><p className="mt-1">{tr("shared.youCanAddTagsOnThe")}</p></div>}
      {options.length > 4 && <Button className="content-tag-menu-expand" aria-expanded={expanded} aria-controls={optionsId}
        onClick={() => setExpanded(value => !value)}>{expanded ? tr("shared.collapseTags") : tr("shared.allTags", options.length)}</Button>}
      {capacity === 0 && <p role="status" className="content-preference-note mt-3">{tr("shared.reachedTheTagLimitRemoveSome", MAX_BLOCKED_TAGS)}</p>}
      {capacity > 0 && capacity < options.filter(tag => !isTagBlocked(tag)).length && <p role="status" className="mt-3 text-[13px] text-mut">{tr("shared.moreTagSlotsAvailable", capacity)}</p>}
      {storageError && <div role="alert" className="content-preference-note mt-3 text-danger"><p>{storageError}</p>
        <Button className="min-h-11 px-3 text-on" onClick={() => { setSubmittedAt(revision); blockTags([]); }}>{tr("content.retrySave")}</Button>
      </div>}
    </div>
    <footer className="content-tag-menu-footer">
      <p id={selectionId} role="status" aria-live="polite" className="sr-only">{validSelected.length ? tr("shared.tagsSelected", validSelected.length) : tr("shared.selectTagsToBlock")}</p>
      <div className="content-tag-menu-actions">
        {onSettings && <Button className="content-tag-menu-manage text-mut" onClick={() => { onClose(); onSettings(); }}>{tr("common.manageBlockedTags")}</Button>}
        {options.length > 0 && <Button variant="primary" aria-label={tr("shared.blockSelectedTags")} aria-describedby={selectionId} disabled={!validSelected.length} onClick={() => { setSubmittedAt(revision); blockTags(validSelected); }}>{tr("shared.block", validSelected.length)}</Button>}
      </div>
    </footer>
  </div>;
  return isMobile ? <Sheet open={open} onClose={onClose} label={tr("posts.notInterested")} z="content-preference-overlay">{content}</Sheet>
    : <Modal open={open} onClose={onClose} label={tr("posts.notInterested")} width={400}>{content}</Modal>;
}
