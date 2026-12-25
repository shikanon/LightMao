import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { currentInterfaceFont, saveInterfaceFont, type InterfaceFont } from '../interface-font';
import './font-settings.css';

const fonts = [
  { id: 'system', name: '系统默认', detail: '跟随系统' },
  { id: 'mao-hand', name: '轻喵手写', detail: '预览版 · 60 字' },
] as const;
const example = '轻喵，明日晴。\n新建会话　定时任务　资料空间　发送消息';

export function FontSettings({ embedded = false }: { embedded?: boolean }) {
  const [font, setFont] = useState(currentInterfaceFont);
  const [error, setError] = useState(false);
  const [sample, setSample] = useState(example);
  const [size, setSize] = useState(24);

  function choose(next: InterfaceFont) {
    try {
      saveInterfaceFont(next);
      setFont(next);
      setError(false);
    } catch {
      setError(true);
    }
  }

  return (
    <section className="interface-font" aria-label="界面字体">
      {!embedded && (
        <header className="page-heading">
          <h1>字体</h1>
        </header>
      )}
      <div className="typeface-options" role="radiogroup" aria-label="字体选择">
        {fonts.map(({ id, name, detail }) => (
          <label className="typeface-option" key={id} data-font={id}>
            <span className="typeface-specimen" aria-hidden="true">
              林间明月
            </span>
            <span className="typeface-label">
              <input
                type="radio"
                name="interface-font"
                aria-label={name}
                checked={font === id}
                onChange={() => choose(id)}
              />
              <strong>{name}</strong>
              <small>{detail}</small>
            </span>
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="inline-error">
          无法保存字体选择，请检查本机存储空间。
        </p>
      )}
      <p className="form-hint">
        选择后立即应用于界面和会话，并保存在本机。手写体缺少的字会用系统字体显示。
      </p>
      <div className="typeface-toolbar">
        <label htmlFor="font-sample">试写</label>
        <button
          className="text-button"
          type="button"
          onClick={() => {
            setSample(example);
            setSize(24);
          }}
        >
          <RotateCcw size={14} aria-hidden="true" /> 重置示例
        </button>
      </div>
      <textarea
        id="font-sample"
        value={sample}
        onChange={(e) => setSample(e.target.value)}
        style={{ fontSize: size }}
        placeholder="输入文字，看看当前字体的效果"
        spellCheck={false}
      />
      <label className="typeface-size">
        预览字号
        <input
          type="range"
          min="12"
          max="48"
          value={size}
          onChange={(e) => setSize(e.target.valueAsNumber)}
          aria-label="预览字号"
        />
        <output>{size} px</output>
      </label>
    </section>
  );
}
