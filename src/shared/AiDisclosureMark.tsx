import Icon from './Icon';
import { AI_DISCLOSURE_LABELS, type PublicAiDisclosure } from './ai-disclosure';
import './ai-disclosure.css';

/**
 * 「AI による生成」 on a public article or project page (#362): a small sparkle and a short label
 * near the title, in its own place apart from the tags. Nothing is shown for 'none'.
 */
export default function AiDisclosureMark({ level }: { level?: PublicAiDisclosure }) {
  if (!level) return null;
  return (
    <p className="ai-disclosure-mark" data-level={level}>
      <Icon name="sparkle" size={16} />
      <span>{AI_DISCLOSURE_LABELS[level]}</span>
    </p>
  );
}
