import { useEffect, useRef, useState } from 'react';
import { Search, Star, X } from 'lucide-react';
import type { Workspace } from '@suite/workspace';
import { useWorkspace } from '@suite/ui';
import { selectionFor, type ContactChoice, type ContactSelected } from '../shared/export';
import { useAvatar } from '../shared/useContacts';
import { useContactChoices } from '../shared/usePicker';
import { initials, shortAddress, tint } from '../shared/schema';
import './contacts.css';

// The contact picker for Chat, Mail, Meet and Calendar on macOS and web.
//
//   import ContactPicker from '../../contacts/web/ContactPicker';
//   <ContactPicker workspace={workspace} onPick={(e) => …} onCancel={…} />
//
// `onPick` receives the `contacts.selected` event: a stable contact ID, the
// display name, the peer address the user chose and, when the card has one,
// its first `email`. Store the ID and address,
// never the name. Cards without a device address are shown but cannot be
// picked. Cards with several addresses ask which one. The event is also
// published to `workspace.onIntegration` unless `publish` is false.

export type ContactPickerProps = {
  workspace: Workspace;
  title?: string;
  /** Hide cards that have no device address instead of showing them disabled. */
  requireAddress?: boolean;
  /** Also send the event to `workspace.publish`. Default true. */
  publish?: boolean;
  onPick: (event: ContactSelected, choice: ContactChoice) => void;
  onCancel: () => void;
};

export default function ContactPicker({
  workspace,
  title = 'Choose a contact',
  requireAddress = false,
  publish = true,
  onPick,
  onCancel,
}: ContactPickerProps) {
  const { space } = useWorkspace(workspace);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { choices, ready } = useContactChoices(workspace, space, { query, requireAddress });
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), []);

  const pick = (choice: ContactChoice, addressId?: string) => {
    const selected = selectionFor(choice, addressId);
    if (!selected) return;
    // The contract's optional `email`: the card's first address, for Mail and Calendar.
    const event: ContactSelected = choice.emails[0] ? { ...selected, email: choice.emails[0] } : selected;
    if (publish) workspace.publish(event);
    onPick(event, choice);
  };

  return (
    <div
      className="contacts-picker"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel();
      }}
    >
      <div className="contacts-picker-head">
        <h2>{title}</h2>
        <button className="contacts-plain" aria-label="Close" onClick={onCancel}>
          <X size={18} />
        </button>
      </div>
      <label className="contacts-search">
        <Search size={16} />
        <input
          ref={search}
          type="search"
          aria-label="Search contacts"
          placeholder="Search name, email or number"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {!space ? (
        <p className="contacts-muted">Set up your workspace to use contacts.</p>
      ) : !ready ? (
        <p className="contacts-muted">Opening contacts…</p>
      ) : !choices.length ? (
        <p className="contacts-muted">{query ? 'No matching contacts.' : 'No contacts with a device address yet.'}</p>
      ) : (
        <ul className="contacts-picker-list">
          {choices.map((c) => (
            <li key={c.id}>
              <button
                className="contacts-picker-row"
                disabled={!c.addresses.length}
                aria-expanded={c.addresses.length > 1 ? open === c.id : undefined}
                onClick={() => (c.addresses.length > 1 ? setOpen(open === c.id ? null : c.id) : pick(c))}
              >
                <ChoiceAvatar w={workspace} choice={c} />
                <span className="contacts-picker-text">
                  <strong>
                    {c.displayName}
                    {c.starred && <Star size={13} className="contacts-star-on" aria-label="Starred" />}
                  </strong>
                  <small>
                    {[c.detail, !c.addresses.length && 'No device address', c.addresses.length > 1 && `${c.addresses.length} devices`]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                </span>
              </button>
              {open === c.id && (
                <div className="contacts-picker-addresses" role="group" aria-label={`Devices for ${c.displayName}`}>
                  {c.addresses.map((a) => (
                    <button key={a.id} onClick={() => pick(c, a.id)}>
                      {a.label || 'Device'} <code>{shortAddress(a.address)}</code>
                    </button>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ChoiceAvatar({ w, choice }: { w: Workspace; choice: ContactChoice }) {
  const avatar = useAvatar(w, choice.avatar);
  return avatar.status === 'local' ? (
    <img className="contacts-avatar small" src={avatar.uri} alt="" />
  ) : (
    <span className="contacts-avatar small" style={{ background: tint(choice.id) }} aria-hidden="true">
      {initials(choice.displayName)}
    </span>
  );
}
