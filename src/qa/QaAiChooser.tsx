import Icon from '../shared/Icon';
import {
  AI_DISCLOSURE_HINTS,
  AI_DISCLOSURE_LABELS,
  AI_DISCLOSURE_LEVELS,
  type AiDisclosureLevel,
} from '../shared/ai-disclosure';
import '../shared/ai-disclosure.css';

/**
 * Q&A の「AI による生成」（#362 と同じ 3 段階・同じ言葉）。記事の選択とちがい、質問・回答の本文と一緒に保存する。
 * MCP で作った下書きは、サーバーが「AI が生成」で作るので、ここにはその値が入って来る。
 */
export default function QaAiChooser({
  name,
  value,
  onChange,
  disabled,
}: {
  name: string;
  value: AiDisclosureLevel;
  onChange: (value: AiDisclosureLevel) => void;
  disabled?: boolean;
}) {
  return (
    <fieldset className="ai-disclosure-chooser qa-ai-chooser" disabled={disabled}>
      <legend>
        <Icon name="sparkle" size={16} /> AI の利用
      </legend>
      <div className="ai-disclosure-options">
        {AI_DISCLOSURE_LEVELS.map((level) => (
          <label className="ai-disclosure-option" key={level}>
            <input
              type="radio"
              name={name}
              value={level}
              checked={value === level}
              onChange={() => onChange(level)}
            />
            <span>{AI_DISCLOSURE_LABELS[level]}</span>
            {AI_DISCLOSURE_HINTS[level] && <small>{AI_DISCLOSURE_HINTS[level]}</small>}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
