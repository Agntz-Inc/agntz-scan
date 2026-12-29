// The scan API's published shapes the library hands to callers. Types only, with nothing from Node or
// the DOM, so the library's declarations compile in any consumer.

/** What `GET /scans/{id}/download` returns. */
export type ReleaseArtifact = {
  type: 'original' | 'sanitized'
  /** A cleaned copy's type can differ from the upload's: an image or SVG comes back as `image/png`. */
  content_type: string
  /** The name the download saves as, with the copy's extension; null when the upload had none. */
  filename: string | null
}

/** The quarantine decision, made once when the scan finished. */
export type Release = {
  allowed: boolean
  /** The rule the decision was made under. */
  policy: string
  reason: string
  /** What the released cleaned copy no longer carries, one plain phrase per kind; empty otherwise. */
  removed: string[]
  /** One sentence to show the person receiving a cleaned copy, as is; null otherwise. */
  message: string | null
  /** What a download returns; null when nothing is released. */
  artifact: ReleaseArtifact | null
}

/** Advice on what to do with the file, decided once when the scan finished. */
export type Decision = {
  outcome: 'allow' | 'review' | 'block' | 'indeterminate'
  /** Stable codes: `finding:<rule_id>`, `type_not_inspected`, `read_in_part`, `scan_failed`… */
  reasons: string[]
  recommended_artifact: 'sanitized' | 'original' | 'none'
}
