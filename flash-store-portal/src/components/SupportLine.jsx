// Stage 0 PR 14. The one place the portal says how to reach Flash. On every
// page, signed in or not: somebody who cannot sign in needs it most.
//
// Email only. Flash has no support phone number, so none is shown.
export const SUPPORT_EMAIL = 'support@flashdelivery.co.za';

export default function SupportLine() {
  return (
    <p className="support-line">
      Need help? <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
    </p>
  );
}
