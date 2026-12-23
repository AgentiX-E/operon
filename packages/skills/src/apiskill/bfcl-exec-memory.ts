// Reference executor for upstream `MemoryAPI_rec_sum`
// (`func_source_code/memory_rec_sum.py` at commit 6ea5797).
//
// The recursive-summarization memory backend keeps one UTF-8 string and
// exposes five tools (`memory_append`, `memory_update`, `memory_clear`,
// `memory_replace`, `memory_retrieve`). Every argument passes through Python
// `str()`, every length ceiling counts Unicode code points, and `replace`
// follows Python `str.replace` (all occurrences; an empty pattern inserts the
// replacement between code points).

import { BfclApiClass, signatures } from './bfcl-exec-base.js';
import { pyStr } from './py-runtime.js';

export const BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH = 10000;

function codePointLength(text: string): number {
  return [...text].length;
}

/** Python `str.replace(old, new)` over code points. */
function pyReplaceAll(text: string, oldText: string, newText: string): string {
  if (oldText === '') {
    return text === '' ? newText : newText + [...text].join(newText) + newText;
  }
  return text.split(oldText).join(newText);
}

export class MemoryAPI_rec_sum extends BfclApiClass {
  static override signatures: ReturnType<typeof signatures> = signatures({
    memory_append: [['text']],
    memory_update: [['text']],
    memory_clear: [[]],
    memory_replace: [['old_text', 'new_text']],
    memory_retrieve: [[]],
  });

  memory!: string;

  _loadScenario(scenario: Record<string, unknown>, _longContext?: boolean): void {
    this.memory = typeof scenario.memory === 'string' ? scenario.memory : '';
  }

  memory_append(text: unknown): Record<string, string> {
    const value = pyStr(text);
    if (codePointLength(this.memory + value) > BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH) {
      return {
        error: 'Entry will be too long after appending. '
          + `Please shorten the entry to less than ${BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH} characters.`,
      };
    }
    this.memory += value;
    return { status: 'Memory appended.' };
  }

  memory_update(text: unknown): Record<string, string> {
    const value = pyStr(text);
    if (codePointLength(value) > BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH) {
      return {
        error: 'Entry will be too long after updating. '
          + `Please shorten the entry to less than ${BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH} characters.`,
      };
    }
    this.memory = value;
    return { status: 'Memory updated.' };
  }

  memory_clear(): Record<string, string> {
    this.memory = '';
    return { status: 'Short term memory cleared.' };
  }

  memory_replace(oldText: unknown, newText: unknown): Record<string, string> {
    const oldValue = pyStr(oldText);
    const newValue = pyStr(newText);
    if (!this.memory.includes(oldValue)) {
      return { error: `Text '${oldValue}' not found in memory.` };
    }
    if (codePointLength(newValue) > BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH) {
      return {
        error: 'Entry will be too long after replacing. '
          + `Please shorten the entry to less than ${BFCL_MEMORY_REC_SUM_MAX_ENTRY_LENGTH} characters.`,
      };
    }
    this.memory = pyReplaceAll(this.memory, oldValue, newValue);
    return { status: 'Memory updated.' };
  }

  memory_retrieve(): Record<string, string> {
    if (this.memory === '') return { error: 'Memory is empty.' };
    return { memory_content: this.memory };
  }
}
