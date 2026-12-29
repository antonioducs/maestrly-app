import { Pressable, ScrollView, View } from 'react-native'
import { useI18n } from '../../i18n'
import { useTheme } from '../../theme/ThemeProvider'
import { fonts } from '../../theme/tokens'
import { Icon } from '../icons'
import { AppText } from '../primitives/Text'

export type QueueStripItem = {
  id: string
  text: string
  attachments?: ReadonlyArray<{ name: string }>
  /** Optional status caption shown under the preview (offline waiting, sending, paused, stopped). */
  status?: string | null
  canEdit?: boolean
  canMoveUp?: boolean
  canMoveDown?: boolean
  canRemove?: boolean
  onEdit?: () => void
  onMoveUp?: () => void
  onMoveDown?: () => void
  onRemove?: () => void
}

function ActionIcon({
  icon,
  label,
  disabled,
  danger,
  onPress,
}: {
  icon: 'arrow-up' | 'arrow-down' | 'pencil' | 'x'
  label: string
  disabled?: boolean
  danger?: boolean
  onPress: () => void
}) {
  const { palette } = useTheme()
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: disabled ? 0.28 : pressed ? 0.65 : 1,
        backgroundColor: pressed && !disabled ? palette.raised : 'transparent',
      })}
    >
      <Icon name={icon} size={15} color={danger ? palette.brick : palette.muted} />
    </Pressable>
  )
}

/**
 * Compact strip above the composer listing queued messages in delivery order (top goes next),
 * matching the desktop queue bar with reorder, edit, and remove controls.
 */
export function QueueStrip({
  items,
  editingId = null,
}: {
  items: readonly QueueStripItem[]
  /** Highlights the queued message currently open in the composer for editing. */
  editingId?: string | null
}) {
  const { palette } = useTheme()
  const { t, plural } = useI18n()
  if (items.length === 0) return null
  const showReorder = items.length > 1
  return (
    <View style={{ paddingHorizontal: 14, paddingTop: 6, paddingBottom: 2, gap: 6 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 4 }}>
        <Icon name="clock" size={13} color={palette.muted} />
        <AppText variant="small" tone="muted" style={{ fontFamily: fonts.bodySemi }}>
          {plural('queue.count', items.length)}
        </AppText>
      </View>
      <ScrollView
        style={{ maxHeight: 164 }}
        contentContainerStyle={{ gap: 6 }}
        nestedScrollEnabled
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {items.map((item) => {
          const isEditing = editingId === item.id
          const trimmed = item.text.trim()
          const attachmentNames = item.attachments?.map((attachment) => attachment.name).filter(Boolean) ?? []
          const preview = trimmed || attachmentNames.join(', ')
          const attachmentHint = trimmed && attachmentNames.length > 0 ? attachmentNames.join(', ') : null
          const subtitle = item.status ?? attachmentHint
          const hasMove = showReorder && (item.onMoveUp || item.onMoveDown)
          return (
            <View
              key={item.id}
              style={{
                flexDirection: 'row',
                alignItems: 'center',
                gap: 4,
                paddingLeft: 12,
                paddingRight: 6,
                paddingVertical: 7,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: isEditing ? palette.brass : palette.line,
                backgroundColor: palette.surface,
              }}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <AppText numberOfLines={1} style={{ fontSize: 14 }}>
                  {preview}
                </AppText>
                {subtitle ? (
                  <AppText variant="small" tone="muted" numberOfLines={1}>
                    {subtitle}
                  </AppText>
                ) : null}
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                {hasMove ? (
                  <>
                    <ActionIcon
                      icon="arrow-up"
                      label={t('queue.moveUp')}
                      disabled={!item.canMoveUp || !item.onMoveUp}
                      onPress={() => item.onMoveUp?.()}
                    />
                    <ActionIcon
                      icon="arrow-down"
                      label={t('queue.moveDown')}
                      disabled={!item.canMoveDown || !item.onMoveDown}
                      onPress={() => item.onMoveDown?.()}
                    />
                  </>
                ) : null}
                {item.canEdit && item.onEdit ? (
                  <ActionIcon icon="pencil" label={t('queue.edit')} onPress={item.onEdit} />
                ) : null}
                {item.canRemove && item.onRemove ? (
                  <ActionIcon icon="x" label={t('queue.remove')} danger onPress={item.onRemove} />
                ) : null}
              </View>
            </View>
          )
        })}
      </ScrollView>
    </View>
  )
}
