import { useEffect, useRef } from 'react';
import { Button } from '@base-ui/react/button';
import { useSearchParams } from 'react-router-dom';
import Icon from '../shared/Icon';
import {
  TEMPLATES,
  topicTemplate,
  weeklyTopic,
  type WritingTemplate,
} from '../shared/writing-prompts';
import './template-picker.css';

/**
 * 書き出しのテンプレート (DECISIONS 2026-12-01): a row of chips over an empty body, like Qiita's
 * templates. This week's topic comes first and adds its tag when the article is published. Once
 * the body has any text the row leaves, so it never competes with the writing itself.
 */
export default function TemplatePicker({
  disabled,
  onPick,
}: {
  disabled: boolean;
  onPick: (template: WritingTemplate, topicTag?: string) => void;
}) {
  const topic = weeklyTopic(Date.now());
  return (
    <div className="template-picker" role="group" aria-label="テンプレートから書き始める">
      <span className="template-picker-label" aria-hidden="true">
        テンプレート
      </span>
      <Button
        className="template-chip template-chip--topic"
        disabled={disabled}
        aria-label={`今週のお題「${topic.title}」で書く`}
        onClick={() => onPick(topicTemplate(topic), topic.tag)}
      >
        <Icon name="sprout" size={14} />
        お題：{topic.title}
      </Button>
      {TEMPLATES.map((template) => (
        <Button
          key={template.key}
          className="template-chip"
          disabled={disabled}
          onClick={() => onPick(template)}
        >
          {template.label}
        </Button>
      ))}
    </div>
  );
}

/** Starts one draft from this week's topic when the page was opened with ?start=topic. */
export function TopicStarter({
  onStart,
}: {
  onStart: (template: WritingTemplate, topicTag: string) => void;
}) {
  const [params, setParams] = useSearchParams();
  const done = useRef(false);
  const wanted = params.get('start') === 'topic';
  useEffect(() => {
    if (!wanted || done.current) return;
    done.current = true;
    const next = new URLSearchParams(params);
    next.delete('start');
    setParams(next, { replace: true });
    const topic = weeklyTopic(Date.now());
    onStart(topicTemplate(topic), topic.tag);
  }, [wanted, params, setParams, onStart]);
  return null;
}
