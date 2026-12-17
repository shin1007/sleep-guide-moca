import React, { useEffect, useState } from 'react';

interface CharacterDisplayProps {
  /** 表示する立ち絵のパス。どの絵にするかは lib/pose.ts の pickPose が決める */
  src: string;
}

// キャッシュバスト：日付を URL に付与して、画像差し替え後も最新を読み込ませる
const bust = (src: string) => `${src}?v=${new Date().toISOString().split('T')[0]}`;

/**
 * 立ち絵を表示する。切り替え時の演出は付けず、読み込みが終わってから差し替える
 * （読み込み中に一瞬空白や壊れ画像が出ないようにするため）。
 */
export const CharacterDisplay: React.FC<CharacterDisplayProps> = ({ src }) => {
  const [current, setCurrent] = useState(() => bust(src));

  useEffect(() => {
    const next = bust(src);
    let cancelled = false;
    const loader = new Image();
    const swap = () => {
      if (!cancelled) setCurrent(next);
    };
    loader.onload = swap;
    loader.onerror = swap; // 失敗しても表示は更新する
    loader.src = next;

    return () => {
      cancelled = true;
    };
  }, [src]);

  return (
    <div className="character-display">
      <img src={current} alt="宮舞モカの立ち絵" className="character-image" />
    </div>
  );
};

export default CharacterDisplay;
