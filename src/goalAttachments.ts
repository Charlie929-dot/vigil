export interface Attachment {
  id: string
  name: string
  kind: 'file' | 'folder' | 'url' | 'screenshot'
  revision: string
  parentId?: string
  removed?: boolean
  original?: boolean
  working?: boolean
  url?: string
}
export interface AttachmentVersion {
  revision: string
  actor: string
  time: number
  message: string
}
export interface AttachmentRequest {
  id?: string
  lease?: string
  accessRevision?: string
  action: 'list' | 'pickFile' | 'pickFolder' | 'screenshot' | 'upload' | 'url' | 'open' | 'edit' | 'save' | 'history' | 'diff' | 'restore' | 'remove' | 'read' | 'write' | 'commit'
  goalId: string
  attachmentId?: string
  revision?: string
  baseRevision?: string
  name?: string
  url?: string
  data?: string // base64
  offset?: number
  transferId?: string
  actor?: string // companion ID for list/read/write/commit
}
export interface AttachmentResult {
  items?: Attachment[]
  item?: Attachment
  versions?: AttachmentVersion[]
  diff?: string
  data?: string
  eof?: boolean
  transferId?: string
  offset?: number
  revision?: string
}
export interface AttachmentAPI {
  goalAttachments(request: AttachmentRequest): Promise<AttachmentResult>
  dropGoalAttachment(goalId: string, file: File): Promise<AttachmentResult>
}
