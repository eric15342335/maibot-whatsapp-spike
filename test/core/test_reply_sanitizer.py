"""deploy/maibot_patches.py, reply sanitizer: model junk in a generated reply (reasoning tags, tool-call text, an echo
of the prompt, placeholders for media) never reaches WhatsApp. The strings are synthetic, shaped like real leaks."""

# ruff: noqa: RUF001  Chinese punctuation on purpose.

import time

import pytest

from src.maisaka.builtin_tool import reply


def clean(text: str) -> str:
    # The name exists only once conftest has patched MaiBot, so mypy may or may not see it.
    return str(reply._wa_sanitize_reply(text))  # type: ignore[attr-defined,unused-ignore]  # pylint: disable=protected-access,no-member


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("草稿，没想好</think>真正的回复", "真正的回复"),
        ("第一稿</think>第二稿</thinking>最终", "最终"),
        ("分析一下</analysis>好的", "好的"),
        ("<think>想一想</think>你好呀", "你好呀"),
        ("嗯<think>想\n一想</think>对", "对"),
        ("<think>只有推理，没有结尾", ""),
        ("<THINKING>\n先想想", ""),
        ("<think>第一段</think><think>第二段没写完", ""),
    ],
)
def test_reasoning_is_dropped(raw: str, expected: str) -> None:
    assert clean(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ('<tool_call>reply>{"after_reply":"stop","attach_emoji":{"a":1},"msg_id":"m1x2y3z"}真正的回复', "真正的回复"),
        ('<tool_call>{"msg_id": "m1"} 好的', "好的"),
        ("说完了！<tool_call>umpteen\tquery: 设定\n当前想法：\n别说\n只输出回复内容。", "说完了！"),
        ('前面<tool_call>{"a": 1}</tool_call>后面', "前面后面"),
        ("<tool_call>reply>{broken json 后面", ""),
        ("<tool_call>就是一段话", ""),
    ],
)
def test_tool_call_text_is_cut(raw: str, expected: str) -> None:
    assert clean(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("哼，不理你\n当前想法：\n“他在逗我”", "哼，不理你"),
        ("好呀\n  Current thought: be nice", "好呀"),
        ("当前想法：先不回", ""),
        ("你正在和人类聊天,现在请你读读之前的聊天记录", ""),
        ("当前想法：\n“。”\n只输出回复内容。", ""),
        ("好的\n记得只输出回复内容", "好的"),
    ],
)
def test_prompt_echo_is_cut(raw: str, expected: str) -> None:
    assert clean(raw) == expected


@pytest.mark.parametrize("kept", ["我写下当前想法：先等十分钟", "好呀 Current thought: be nice"])
def test_prompt_echo_words_inside_a_line_are_kept(kept: str) -> None:
    assert clean(kept) == kept


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("[图片]找到了，给你", "找到了，给你"),
        ("[圖片]", ""),
        ("挑衅是吧[表情包]", "挑衅是吧"),
        ("[表情包: 委屈,哭泣]", ""),
        ("[表情包：一只鲸鱼翻了个身，尾巴拍出“拿去吧”的水花]", ""),
        ("[图片，识别中.....]看到了", "看到了"),
        ("[图片3: 一只猫]看", "看"),
        ("[语音: 明天见]好", "好"),
        ("[语音消息，转录失败]嗯", "嗯"),
        ("[回复消息] 对", "对"),
        ("[回复了阿明的消息: 吃了吗] 吃了", "吃了"),
        ("[回复了小林的消息: 选 [A]] 选B", "选B"),
        ("[回复了一条消息，但原消息已无法访问]好", "好"),
        ("【语音】听不清", "听不清"),
        ("[文件] 报告.pdf", "报告.pdf"),
        ("发你了 [文件] 报告.pdf，大小: 1024，类型: application/pdf\n看看", "发你了\n看看"),
        ("[文件] 报告.pdf，大小: 1024", ""),
        ("说好十张\n\n[表情包]🐋", "说好十张\n\n🐋"),
        ("一  [图片]  二", "一 二"),
        ("上\n[图片]\n下", "上\n下"),
        (
            "[图][圖][表情][语音消息][引用消息][转发消息][轉發消息][回覆消息][空消息][非标准消息][自定义消息][語音]"
            "[图片内容不可用]好",
            "好",
        ),
    ],
)
def test_media_placeholders_are_removed(raw: str, expected: str) -> None:
    assert clean(raw) == expected


@pytest.mark.parametrize(
    "kept",
    [
        "[笑]",
        "(｡•́︿•̀｡) [哭哭]",
        "选项 [A] 或 [B]",
        "【公告】明天放假",
        "第一行\n  缩进  的行",
        "[图片设置] 在右上角",
        "[语音通话]打不通",
        "[回复]",
    ],
)
def test_ordinary_text_and_other_brackets_are_kept(kept: str) -> None:
    assert clean(kept) == kept


def test_whitespace_away_from_a_removed_placeholder_is_kept() -> None:
    code = "代码如下：\n\n```\ndef f():\n    return  1\n\n\n```\n  看  这里 [图片]"
    assert clean(code) == "代码如下：\n\n```\ndef f():\n    return  1\n\n\n```\n  看  这里"


@pytest.mark.parametrize(
    "raw",
    [
        "前" + "<tool_call>" * 4600,
        "<tool_call>" + " " * 25000 + "\t" * 25000 + "x",
        "<tool_call>reply>" + " " * 50000,
        "好" + ("<tool_call>" + " \t" * 10) * 1600 + " " * 15000,
        "[回复了X的消息: " + "[A" * 25000,
        "\n".join(["[文件] a，大小: 1，大小: 2"] * 2000 + ["，大小: 3" * 2000]),
    ],
)
def test_malformed_input_is_linear(raw: str) -> None:
    assert len(raw) >= 45000
    start = time.perf_counter()
    clean(raw)
    assert time.perf_counter() - start < 0.3
