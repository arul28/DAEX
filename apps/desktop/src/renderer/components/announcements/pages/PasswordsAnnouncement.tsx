import { Devices, EyeSlash, LockKey, Password } from "@phosphor-icons/react";
import type { AnnouncementPageProps } from "../announcementPages";
import { TINT, WhatsNewFeature } from "./WhatsNewFeature";
import picture from "./assets/passwords.webp";
import bear from "../../../assets/bots/stills-192/bear.webp";

export default function PasswordsAnnouncement({ close }: AnnouncementPageProps) {
  return (
    <WhatsNewFeature
      close={close}
      place={{ icon: <LockKey weight="fill" color="#14b8a6" />, name: "Passwords & Secrets" }}
      headline="Logins your agents *can use*."
      sentence="Save logins, 2FA codes, passkeys and API keys, encrypted on your account. Agents use them without ever seeing them."
      scout={bear}
      callouts={[
        { spot: "top-left", icon: <EyeSlash weight="fill" />, title: "Agents never see them", detail: "They sign in without reading them" },
        { spot: "right", icon: <Password weight="fill" />, tint: TINT.green, title: "Live 2FA codes", detail: "Passkeys and API keys too" },
        { spot: "bottom-left", icon: <Devices weight="fill" />, tint: TINT.sky, title: "On every computer", detail: "Encrypted on your account" },
      ]}
      action={{ tipId: "secrets", label: "Open Passwords & Secrets" }}
      picture={{ src: picture, width: 1600, height: 974, alt: "A saved GitHub login with its password hidden and a live 2FA code" }}
    />
  );
}
