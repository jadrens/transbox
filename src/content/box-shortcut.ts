export function getOpenBoxShortcutAction(
  inAIMode: boolean,
  selectedText: string | undefined,
  lastTranslatedSource: string
): 'translate-selection' | 'switch-to-translation' | 'close' {
  if (selectedText && selectedText !== lastTranslatedSource) return 'translate-selection';
  return inAIMode ? 'switch-to-translation' : 'close';
}
