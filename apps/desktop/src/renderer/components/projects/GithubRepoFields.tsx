import { useId, useState, type ReactNode, type Ref } from "react";
import { GlobeHemisphereWest, LockSimple } from "@phosphor-icons/react";
import { BrandMark } from "../terminals/workToolBrandMarks";
import "./projectFlow.css";

/** GitHub's avatar for a login, or the GitHub mark while there is none. */
export function ProjectGithubAvatar({ login, size = 18 }: { login: string; size?: number }) {
  const [failed, setFailed] = useState<string | null>(null);
  if (!login || login === failed) return <BrandMark brand="github" size={size - 2} />;
  return (
    <img
      src={`https://avatars.githubusercontent.com/${encodeURIComponent(login)}?size=${size * 2}`}
      width={size}
      height={size}
      alt=""
      className="shrink-0 rounded-full"
      onError={() => setFailed(login)}
    />
  );
}

type RepoField = {
  value: string;
  onChange: (next: string) => void;
  onBlur?: () => void;
  placeholder: string;
  /** The sentence under the fields, or null while the value is fine (or not judged yet). */
  error: string | null;
  inputRef?: Ref<HTMLInputElement>;
};

/**
 * A new GitHub repository in one look, wherever a project is published: Add a
 * project, the Publish dialog and the card in a chat. Owner and name, an
 * optional description, Private or Public, and the address they make.
 */
export function GithubRepoFields({
  owner,
  name,
  avatarLogin,
  shownOwner,
  shownName,
  description,
  onDescriptionChange,
  isPrivate,
  onPrivateChange,
  visibilityNote,
  disabled,
}: {
  owner: RepoField;
  name: RepoField;
  /** The login whose picture shows, or "" for the GitHub mark. */
  avatarLogin: string;
  /** The owner and name of the address line; "" shows an example in quiet ink. */
  shownOwner: string;
  shownName: string;
  description: string;
  onDescriptionChange: (next: string) => void;
  isPrivate: boolean;
  onPrivateChange: (next: boolean) => void;
  /** A quiet line about the chosen visibility, under the address. */
  visibilityNote?: string | null;
  disabled: boolean;
}) {
  const id = useId();
  const field = (kind: "owner" | "name", input: RepoField) => (
    <input
      ref={input.inputRef}
      id={`${id}-${kind}`}
      type="text"
      autoComplete="off"
      autoCapitalize="none"
      spellCheck={false}
      maxLength={kind === "name" ? 100 : undefined}
      disabled={disabled}
      aria-invalid={input.error ? "true" : undefined}
      aria-describedby={input.error ? `${id}-${kind}-error` : undefined}
      placeholder={input.placeholder}
      value={input.value}
      onChange={(event) => input.onChange(event.target.value)}
      onBlur={input.onBlur}
      className="kit-input"
    />
  );
  return (
    <div className="ade-project-repo-form">
      <div className="ade-project-repo-fields">
        <div className="ade-project-field-group">
          <label htmlFor={`${id}-owner`} className="ade-project-field-label">Owner</label>
          <div className="ade-project-owner-wrap">
            <span className="ade-project-owner-prefix"><ProjectGithubAvatar login={avatarLogin} /></span>
            {field("owner", owner)}
          </div>
        </div>
        <span className="ade-project-repo-slash" aria-hidden="true">/</span>
        <div className="ade-project-field-group">
          <label htmlFor={`${id}-name`} className="ade-project-field-label">Repository name</label>
          {field("name", name)}
        </div>
      </div>
      {owner.error ? <p id={`${id}-owner-error`} className="ade-project-error" role="alert">{owner.error}</p> : null}
      {name.error ? <p id={`${id}-name-error`} className="ade-project-error" role="alert">{name.error}</p> : null}

      <div className="ade-project-github-options">
        <div className="ade-project-field-group">
          <label htmlFor={`${id}-description`} className="ade-project-field-label">
            Description <span>Optional</span>
          </label>
          <input
            id={`${id}-description`}
            type="text"
            autoComplete="off"
            maxLength={350}
            disabled={disabled}
            placeholder="Short description"
            value={description}
            onChange={(event) => onDescriptionChange(event.target.value)}
            className="kit-input"
          />
        </div>
        <div className="ade-project-visibility" role="radiogroup" aria-label="Repository visibility">
          {([true, false] as const).map((forPrivate) => (
            <label key={String(forPrivate)}>
              <input
                type="radio"
                name={`${id}-visibility`}
                value={forPrivate ? "private" : "public"}
                checked={isPrivate === forPrivate}
                disabled={disabled}
                onChange={() => onPrivateChange(forPrivate)}
              />
              {forPrivate
                ? <><LockSimple size={13} weight="bold" aria-hidden />Private</>
                : <><GlobeHemisphereWest size={13} weight="bold" aria-hidden />Public</>}
            </label>
          ))}
        </div>
      </div>

      <div className="ade-project-repo-strip" data-visibility={isPrivate ? "private" : "public"}>
        <span className="font-mono truncate" data-empty={!shownName || undefined}>
          github.com/{shownOwner || "owner"}/<b>{shownName || "my-project"}</b>
        </span>
        <span className="ade-project-repo-access">
          {isPrivate
            ? <><LockSimple size={12} weight="fill" aria-hidden />Private</>
            : <><GlobeHemisphereWest size={12} weight="fill" aria-hidden />Public</>}
        </span>
      </div>
      {visibilityNote ? <p className="ade-project-repo-note" role="status">{visibilityNote}</p> : null}
    </div>
  );
}

/** The same box while no GitHub account is connected: what a connect gives, and the button. */
export function GithubConnectBox({ detail, action }: { detail: ReactNode; action?: ReactNode }) {
  return (
    <div className="ade-project-publish-box">
      <div className="ade-project-publish-head">
        <div className="ade-project-publish-title">
          <div>
            <strong>Connect GitHub first</strong>
            <small>{detail}</small>
          </div>
        </div>
        {action}
      </div>
    </div>
  );
}
