-- An approved device sign-in asks whether its code is a cloud computer's join
-- (`approvalOf` in `src/deviceAuthorization.ts`).
-- Additive only: the Worker works without them.
create index if not exists cloud_launches_join_user_code on cloud_launches (join_user_code) where join_user_code is not null;
create index if not exists cloud_computer_sign_ins_join_user_code on cloud_computer_sign_ins (join_user_code) where join_user_code is not null;
