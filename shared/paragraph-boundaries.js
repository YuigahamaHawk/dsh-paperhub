export const PARAGRAPH_BOUNDARY_BATCH_SIZE = 8

export const isParagraphBoundaryDecision = value => ['merge', 'separate', 'uncertain'].includes(value)
