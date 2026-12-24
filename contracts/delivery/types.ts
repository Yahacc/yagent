/** 已提交产物的可见信息。 */
export interface ArtifactRef {
  /** 服务端分配的产物 UUID。 */
  id: string
  /** 首版仅支持 Markdown 产物。 */
  kind: "markdown"
  /** 下载文件名，不含目录。 */
  name: string
  /** 单一 Markdown 媒体类型。 */
  mediaType: "text/markdown"
  /** 冻结内容的字节数。 */
  sizeBytes: number
}
