# JDWP 文档索引

本目录包含 JDWP（Java Debug Wire Protocol）相关的技术文档，用于指导 cli-debugger 的开发与调试。

## 文档列表

### 1. [协议概述](./protocol-overview.md)

JDWP 协议的基础知识，包括协议架构、命令集与数据包格式、ID 类型与线程状态、挂起与事件机制、常见错误码。
适合初次了解 JDWP 协议的开发者。

### 2. [命令参考](./commands-reference.md)

JDWP 命令的完整参考，包括各命令集的参数与返回值、高级 API（`DebugProtocol` 接口）与使用示例。
适合需要查找特定命令用法的开发者。

### 3. [快速参考](./quick-reference.md)

命令集索引、按功能分类的命令表与常量参考，适合快速定位功能。

### 4. [线程管理](./thread-management.md)

线程生命周期与状态、挂起机制、获取栈帧的前提条件、正确的调试流程与常见陷阱。
适合需要理解线程挂起与栈帧获取机制的开发者。

### 5. [最佳实践](./best-practices.md)

连接管理、线程与栈帧操作、断点管理、单步调试、事件处理、错误处理与性能优化。
适合使用 JDWP API 进行开发的开发者。

## 快速导航

- **JDWP 协议基础** → [协议概述](./protocol-overview.md)
- **全部命令** → [命令参考](./commands-reference.md)
- **快速查找命令** → [快速参考](./quick-reference.md)
- **正确挂起线程** → [线程管理](./thread-management.md)
- **正确使用 API** → [最佳实践](./best-practices.md)

## 命令集概览

| 命令集 | 编号 | 实现文件 | 主要功能 |
| --- | --- | --- | --- |
| VirtualMachine | 1 | `vm.ts` | VM 生命周期、版本、能力 |
| ReferenceType | 2 | `reference-type.ts` | 类结构、字段、方法 |
| ClassType | 3 | `class-type.ts` | 继承、静态方法调用 |
| Method | 5 | `method.ts` | 行号表、变量表、字节码 |
| ObjectReference | 7 | `object-reference.ts` | 实例字段、方法调用 |
| StringReference | 8 | `string-reference.ts` | 字符串值 |
| ThreadReference | 11 | `thread.ts` | 线程控制、栈帧 |
| ThreadGroupReference | 12 | `thread-group-reference.ts` | 线程组 |
| ArrayReference | 13 | `array-reference.ts` | 数组操作 |
| ClassLoaderReference | 14 | `class-loader-reference.ts` | 类加载器 |
| EventRequest | 15 | `event.ts` | 事件请求 |
| StackFrame | 16 | `stack-frame.ts` | 栈帧变量 |
| ClassObjectReference | 17 | `class-object-reference.ts` | 类对象 |
| ModuleReference | 18 | `module-reference.ts` | 模块（Java 9+） |

详细命令列表见 [命令参考](./commands-reference.md) 或 [快速参考](./quick-reference.md)。

## 参考资源

- [JDWP Specification](https://docs.oracle.com/javase/specs/jvms/se11/html/jvms-4.html)
- [JPDA Overview](https://docs.oracle.com/javase/11/docs/api/jdk.jdi/module-summary.html)
- [JDI API](https://docs.oracle.com/javase/11/docs/api/jdk.jdi/com/sun/jdi/package-summary.html)
- [中文命令速查](./commands-quick-reference.md)
- [Java 远程调试部署说明](../guides/deployment.md)