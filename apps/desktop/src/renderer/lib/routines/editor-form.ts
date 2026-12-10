import type { ChatPermMode } from '../../../shared/chat'
import type {
  RoutineDraft,
  RoutineMissed,
  RoutineModel,
  RoutineNotify,
  RoutineRetentionDays,
} from '../../../shared/routines'
import {
  scheduleFormFrom,
  scheduleFromForm,
  systemTimeZone,
  validateScheduleForm,
  type ScheduleFormErrorField,
  type ScheduleFormState,
} from './schedule-form'
import type { RoutineTranslator } from './schedule-text'

export { systemTimeZone }

export interface RoutineEditorForm extends ScheduleFormState {
  title: string
  instruction: string
  missed: RoutineMissed
  permMode: ChatPermMode
  model: RoutineModel
  notify: RoutineNotify
  retentionDays: RoutineRetentionDays
}

export type RoutineEditorErrorField = 'title' | 'instruction' | ScheduleFormErrorField

export type RoutineValidationResult =
  | { ok: true; draft: RoutineDraft }
  | { ok: false; field: RoutineEditorErrorField; message: string }

export function formFromDraft(draft: RoutineDraft, fallbackTz = systemTimeZone()): RoutineEditorForm {
  return {
    ...scheduleFormFrom(draft.schedule, fallbackTz),
    title: draft.title,
    instruction: draft.instruction,
    missed: draft.missed,
    permMode: draft.permMode,
    model: { ...draft.model },
    notify: draft.notify,
    retentionDays: draft.retentionDays,
  }
}

export function draftFromForm(form: RoutineEditorForm): RoutineDraft {
  return {
    title: form.title.trim(),
    instruction: form.instruction.trim(),
    schedule: scheduleFromForm(form),
    permMode: form.permMode,
    model: { ...form.model },
    notify: form.notify,
    missed: form.missed,
    retentionDays: form.retentionDays,
  }
}

export function validateEditorForm(form: RoutineEditorForm, t: RoutineTranslator): RoutineValidationResult {
  if (!form.title.trim()) {
    return { ok: false, field: 'title', message: t('editor.errors.titleRequired') }
  }
  if (!form.instruction.trim()) {
    return { ok: false, field: 'instruction', message: t('editor.errors.promptRequired') }
  }
  const checked = validateScheduleForm(form)
  if (!checked.ok) {
    return {
      ok: false,
      field: checked.field,
      message: t(`editor.errors.${checked.code}`),
    }
  }
  return {
    ok: true,
    draft: {
      title: form.title.trim(),
      instruction: form.instruction.trim(),
      schedule: checked.schedule,
      permMode: form.permMode,
      model: { ...form.model },
      notify: form.notify,
      missed: form.missed,
      retentionDays: form.retentionDays,
    },
  }
}
