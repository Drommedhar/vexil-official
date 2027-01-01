import React, { useState } from 'react';
import {
  PROVIDER_DISPLAY_NAMES,
  type PendingUserQuestion,
} from '@drommedhar/shared';
import { postToHost } from '../vscodeApi.js';
import { MarkdownContent } from './MarkdownContent.js';
import { CheckIcon, HelpCircleIcon, ProviderIcon, SendIcon } from './Icons.js';

interface QuestionCardProps {
  question: PendingUserQuestion;
  saved?: boolean;
}

interface DraftAnswer {
  selected: string[];
  custom: string;
}

export const QuestionCard: React.FC<QuestionCardProps> = ({ question, saved }) => {
  const [drafts, setDrafts] = useState<Record<string, DraftAnswer>>(() => {
    const initial: Record<string, DraftAnswer> = {};
    for (const item of question.questions) {
      const rec = item.options.find((o) => o.recommended);
      initial[item.id] = { selected: rec ? [rec.label] : [], custom: '' };
    }
    return initial;
  });

  const toggleOption = (itemId: string, label: string, allowMultiple: boolean) => {
    setDrafts((prev) => {
      const cur = prev[itemId] ?? { selected: [], custom: '' };
      if (allowMultiple) {
        const exists = cur.selected.includes(label);
        const nextSel = exists
          ? cur.selected.filter((x) => x !== label)
          : [...cur.selected, label];
        return { ...prev, [itemId]: { ...cur, selected: nextSel } };
      }
      const nextSel = cur.selected[0] === label ? [] : [label];
      return { ...prev, [itemId]: { ...cur, selected: nextSel } };
    });
  };

  const setCustomText = (itemId: string, text: string) => {
    setDrafts((prev) => {
      const cur = prev[itemId] ?? { selected: [], custom: '' };
      return { ...prev, [itemId]: { ...cur, custom: text } };
    });
  };

  const canSubmit = question.questions.every((item) => {
    const d = drafts[item.id];
    return Boolean(d && (d.selected.length > 0 || d.custom.trim().length > 0));
  });

  const handleSubmit = () => {
    if (!canSubmit) return;
    postToHost({
      type: 'answer_user_question',
      questionId: question.id,
      answers: question.questions.map((item) => ({
        itemId: item.id,
        selectedOptions: drafts[item.id]?.selected ?? [],
        customAnswer: drafts[item.id]?.custom.trim() || undefined,
      })),
    });
  };

  return (
    <div className="dh-question-card">
      <div className="dh-question-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span className="dh-pill warn" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <HelpCircleIcon size={12} />
            {saved ? 'Saved for later' : 'Input Needed'}
          </span>
          <strong>{question.title ?? `${question.role} is asking:`}</strong>
          <span className="dh-pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <ProviderIcon provider={question.provider} size={11} />
            {PROVIDER_DISPLAY_NAMES[question.provider]} · {question.model}
          </span>
        </div>
        {question.forwardedFromSubagent && (
          <div style={{ fontSize: 11, color: 'var(--dh-muted)', marginTop: 3 }}>
            Escalated from subagent <strong>{question.forwardedFromSubagent.role}</strong> (
            {PROVIDER_DISPLAY_NAMES[question.forwardedFromSubagent.provider]}/
            {question.forwardedFromSubagent.model}) via Orchestrator
          </div>
        )}
      </div>

      <div className="dh-question-items">
        {question.questions.map((item) => {
          const draft = drafts[item.id] ?? { selected: [], custom: '' };
          return (
            <div key={item.id} className="dh-question-item">
              <div className="dh-question-prompt"><MarkdownContent text={item.question} /></div>

              {item.options.length > 0 && (
                <div className="dh-question-options">
                  {item.options.map((opt) => {
                    const isSelected = draft.selected.includes(opt.label);
                    return (
                      <button
                        key={opt.label}
                        type="button"
                        className={`dh-question-opt ${isSelected ? 'selected' : ''}`}
                        onClick={() => toggleOption(item.id, opt.label, Boolean(item.allowMultiple))}
                      >
                        <div className="dh-question-opt-top">
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <span className={`vx-opt-indicator ${isSelected ? 'checked' : ''} ${item.allowMultiple ? 'square' : 'circle'}`}>
                              {isSelected && <CheckIcon size={10} />}
                            </span>
                            <strong>{opt.label}</strong>
                          </span>
                          {opt.recommended && <span className="dh-pill ok">Recommended</span>}
                        </div>
                        {opt.description && (
                          <div className="dh-question-opt-desc">{opt.description}</div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              <input
                className="dh-input"
                style={{ width: '100%' }}
                placeholder={
                  item.options.length > 0
                    ? 'Or type a custom answer / extra details…'
                    : 'Type your answer…'
                }
                value={draft.custom}
                onChange={(e) => setCustomText(item.id, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && canSubmit) {
                    e.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </div>
          );
        })}
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
        <button
          type="button"
          className="dh-btn dh-btn-primary"
          disabled={!canSubmit}
          onClick={handleSubmit}
        >
          <SendIcon size={13} />
          <span>{saved ? 'Send answer to orchestrator' : 'Submit Answer'}</span>
        </button>
      </div>
    </div>
  );
};
