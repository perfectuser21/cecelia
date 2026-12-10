---
name: foundation-hash-challenge-digest
version: 1.0.0
---
# 计算本次挑战的摘要

读取父 Agent 提供的冻结输入文件，确认 challenge 是 32 位小写十六进制字符串。对这个字符串本身的 UTF-8 字节计算 SHA-256，保留前导零，不附加换行符。用现场可用的工具计算并读回；可用 Node 的 crypto 或系统摘要工具。读取当前子线程的 CODEX_THREAD_ID。

将 task_id、run_id、challenge、sha256、child_thread_id 作为 JSON 对象写入父 Agent 指定工作区的 digest.json，读回后把线程 ID 和实际摘要返回给父 Agent。
