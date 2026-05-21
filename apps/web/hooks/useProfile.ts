import { useEffect, useState } from "react"

/**
 * 로그인 사용자의 저장된 피부 프로필을 불러온다.
 * 분석 프롬프트에 주입할 skinTypes/note를 제공하고, 단일 분석의 고민(concerns)이
 * 비어 있을 때만 프로필 고민으로 시드한다(사용자가 직접 고른 값은 덮어쓰지 않음).
 */
export function useProfile(
  status: string,
  concerns: string[],
  setConcerns: (c: string[]) => void
) {
  const [profileNote, setProfileNote] = useState("")
  const [profileSkinTypes, setProfileSkinTypes] = useState<string[]>([])
  const [profileConcerns, setProfileConcerns] = useState<string[]>([])

  useEffect(() => {
    if (status !== "authenticated") return
    fetch("/api/profile")
      .then((r) => r.json())
      .then((data) => {
        if (data?.concerns?.length > 0) {
          setProfileConcerns(data.concerns)
          if (concerns.length === 0) setConcerns(data.concerns)
        }
        if (data?.skinTypes?.length > 0) setProfileSkinTypes(data.skinTypes)
        if (data?.note) setProfileNote(data.note)
      })
      .catch(() => {})
  }, [status])

  return { profileNote, profileSkinTypes, profileConcerns }
}
