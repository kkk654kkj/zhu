#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""生成本地轻量意图分类器权重（纯标准库，训练 offline，运行时零依赖）。

产物：src/assets/voice/intent/intent-model.json
模型：字符 unigram + bigram 的多项式朴素贝叶斯；只用于 strict 规则拒识后的二次判断。
不用 ONNX、不联网、不上传任何数据；权重由本脚本从词表/同音表/负样例确定性生成。
"""
import json
import math
import os
import re
from collections import Counter, defaultdict

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'src', 'assets', 'voice', 'intent', 'intent-model.json')

WAKE = re.compile(r'^(小猪小猪小猪|小猪小猪|猪猪猪|小猪|猪猪|猪|朱|珠|诸|竹)')
PUNCT = re.compile(r'[，。！？、,.!?\s~～\-—…：:；;「」『』“”"\']+')

POS = {
    'next': [
        '下一首', '下一曲', '下一个', '下一支', '下首', '下曲', '下个',
        '换首歌', '换一首', '换歌', '切歌', '切一首', '切下一首', '跳过', '下一',
        '下一手', '下一受', '下一收', '下一守', '切个', '切戈', '切哥', '切各',
        '七个', '七哥', '下一瘦', '下亿', '跳锅', '条过', '换收歌', '换首哥'
    ],
    'prev': [
        '上一首', '上一曲', '上一个', '上一支', '上首', '上曲', '上个',
        '前一首', '前曲', '回上一首', '退一首', '上一', '上一手', '上一受',
        '上一收', '上一守', '上一瘦', '上衣', '上移', '上义'
    ],
    'pause': ['暂停播放', '暂停一下', '暂停', '停一下', '停一停', '停下', '先停', '别放', '停',
              '暂庭', '战停', '暂订', '战厅', '赞停', '暂亭'],
    'play': ['继续播放', '继续听', '继续', '接着播', '接着放', '开始播放', '播放', '放', '开始',
             '继续波放', '继续播方', '接着放', '接着播'],
    'stop': ['停止播放', '停止', '停播', '别放了', '停只', '亭止', '停指'],
    'mute': ['静音', '闭嘴', '别出声', '净音', '静因', '净因', '静阴'],
    'unmute': ['取消静音', '解除静音', '恢复声音', '别静音', '不要静音'],
    'volumeUp': ['音量调大', '声音调大', '音量增大', '提高音量', '大声一点', '音量加', '声音大一点'],
    'volumeDown': ['音量调小', '声音调小', '降低音量', '小声一点', '音量减', '声音小一点'],
    'volume': ['音量调到三十', '音量设为五十', '声音调到二十', '音量八十'],
    'mode': ['随机模式', '单曲循环', '顺序播放', '列表循环', '随机播放', '单曲模式', '顺序模式'],
    'favorite': ['收藏', '喜欢', '红心', '手藏', '收臧', '收仓'],
    'unfavorite': ['取消收藏', '取消喜欢', '移除红心', '不喜欢'],
    'seek': ['快进', '前进', '往后', '快退', '后退', '往前', '块进', '块退', '快近', '快推'],
    'playSong': ['播放晴天', '来一首孤勇者', '我想听稻香', '我要听周杰伦', '点歌告白气球',
                 '放一下七里香', '放首晴天', '那个我想听晴天', '帮我播放晴天'],
    'unknown': [
        '想听一首歌', '唱一首晴天', '这个歌词有一首', '今天天气不错', '我特奥特特特奥特具',
        '不好意思啊不需谢谢谢', '随便说一句', '明天去上班', '这首歌真好听', 'thank you',
        '播放音乐列表里', '什么了好贝', '听一首歌吧', '歌词唱着下一首', '想一首', '唱一首',
        '这个暂停按钮', '音乐声音大一点', '我在吃饭', '不是这个', '算了没事', '你看这个',
        '房间里有点热', '把灯关一下', '我要喝水', '外面下雨了', '手机没电了', '明天再听吧'
    ]
}

PREFIX = ['', '', '', '嗯', '那个', '请', '帮我', '给我', '小猪', '猪', '小猪小猪']
SUFFIX = ['', '', '', '吧', '啊', '呀', '哦', '呢', '一下']


def norm(text):
    s = PUNCT.sub('', str(text or '')).lower()
    for _ in range(3):
        m = WAKE.match(s)
        if not m:
            break
        s = s[m.end():]
    return s


def feats(text):
    s = norm(text)
    if not s:
        return []
    out = ['u:' + c for c in s]
    out += ['b:' + s[i:i + 2] for i in range(len(s) - 1)]
    # 长度桶：让模型对「短命令 vs 长句」有一点敏感性
    out.append('len:' + ('1' if len(s) <= 3 else '2' if len(s) <= 6 else '3'))
    return out


def samples():
    data = defaultdict(list)
    for label, phrases in POS.items():
        for phrase in phrases:
            for p in PREFIX:
                for s in SUFFIX:
                    text = p + phrase + s
                    data[label].append(text)
                    # 负样例也带同样前后缀，避免模型只会认「嗯」这种礼貌词
                    if label == 'unknown':
                        continue
            data[label].append(phrase)
    # 负样例补一些「歌词里碰巧有动作词」的组合
    for n in ['歌词', '声音', '音乐', '视频', '小说']:
        for a in ['下一首', '上一首', '暂停', '播放', '切歌', '继续']:
            data['unknown'].append(n + a)
            data['unknown'].append(a + n)
    return data


def main():
    data = samples()
    labels = sorted(data.keys())
    vocab = set()
    counts = {label: Counter() for label in labels}
    docs = {label: 0 for label in labels}
    for label in labels:
        for text in data[label]:
            f = feats(text)
            if not f:
                continue
            docs[label] += 1
            counts[label].update(f)
            vocab.update(f)
    vocab = sorted(vocab)
    vidx = {t: i for i, t in enumerate(vocab)}
    alpha = 0.25
    log_prior = []
    log_prob = []
    default = []
    total_docs = sum(docs.values())
    for label in labels:
        log_prior.append(math.log((docs[label] + 1) / (total_docs + len(labels))))
        denom = sum(counts[label].values()) + alpha * (len(vocab) + 1)
        row = [math.log((counts[label][t] + alpha) / denom) for t in vocab]
        log_prob.append(row)
        default.append(math.log(alpha / denom))
    model = {
        'version': 1,
        'kind': 'char-ngram-multinomial-nb',
        'labels': labels,
        'vocab': vidx,
        'logPrior': [round(x, 6) for x in log_prior],
        'logProb': [[round(x, 6) for x in row] for row in log_prob],
        'defaultLogProb': [round(x, 6) for x in default]
    }
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        json.dump(model, f, ensure_ascii=False, separators=(',', ':'))
    print('wrote %s (%d bytes, %d labels, %d vocab)' %
          (OUT, os.path.getsize(OUT), len(labels), len(vocab)))


if __name__ == '__main__':
    main()
