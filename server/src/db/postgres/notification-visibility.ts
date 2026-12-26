export function notificationVisibility(schema: string) {
  return `((n.invitation_id IS NULL AND EXISTS (SELECT 1 FROM "${schema}".project_members m WHERE m.project_id=n.project_id AND m.user_id=n.user_id AND (m.role='owner' OR EXISTS (SELECT 1 FROM "${schema}".users u JOIN "${schema}".email_verifications e ON e.user_id=u.id AND e.email=u.email WHERE u.id=m.user_id AND e.verified_at IS NOT NULL)))) OR EXISTS (SELECT 1 FROM "${schema}".project_invitations i WHERE i.id=n.invitation_id AND i.claimed_by_user_id=n.user_id AND i.status='pending' AND i.expires_at > to_timestamp($2::double precision / 1000)
      AND EXISTS (SELECT 1 FROM "${schema}".project_members owner_member
        JOIN "${schema}".users inviter ON inviter.id=owner_member.user_id
        JOIN "${schema}".email_verifications proof ON proof.user_id=inviter.id AND proof.email=inviter.email
        JOIN "${schema}".users claimant ON claimant.id=n.user_id
        WHERE owner_member.project_id=i.project_id AND owner_member.user_id=i.invited_by_user_id
          AND (owner_member.role='owner' OR (owner_member.role='admin' AND i.role='member'))
          AND proof.verified_at IS NOT NULL AND lower(btrim(claimant.email))=i.email_normalized)))`;
}
