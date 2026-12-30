# Changelog

All notable changes to Yapha LMS. Format based on [Keep a Changelog](https://keepachangelog.com/); versions follow [SemVer](https://semver.org/).

## [Unreleased]
### Changed
- New certificate design: framed page with the logo, title, learner and course centred; the Head of Faculty's name, title and signature, a "Certified" seal and the issue date along the bottom; the certificate ID in the footer. In the organisation's colours. Long names and titles fit; names with letters such as ṣ print correctly. Fonts: Playfair Display and Inter (SIL Open Font License, in `backend/assets/fonts`).
- **Admin › Settings › Certificates**: the Head of Faculty's name, title and signature (upload, private file), with a certificate preview. Copied onto each certificate when it is issued (migration `013`). Yapha's Head of Faculty is set to Oghenetega Osuzoka.

## [1.0.1] - 2026-11-30
### Added
- Course unlocking. Sections open in order in every course: each opens when every lesson in the one before is complete and every quiz is passed. Optionally a course opens a set number of hours or days after enrolment. Teachers set the delay with the course content (it takes effect on approval); Admins can set it directly (`courses` `setUnlock`, audited as `course.unlock_set`). The server refuses locked lessons and quizzes; the player shows locks and why.
- Audit event `course.edit` for every change to a published course's details, with the old and new values. The Admin's review page shows the changed details next to the live ones, and the review queue marks revisions that change them.
- Migration `012_edit_published_courses.sql` (`course_versions.meta`).

### Changed
- Editing a published course: changes to its details (title, summary, description, outline, category, level, language, thumbnail) now wait on the course's revision with any lesson changes, and reach learners only when an Admin approves them. Before, they went live straight away.
- Admins can edit any course (details, lessons, quizzes and the completion rule) and submit it for review, like its teacher.

## [Unreleased]
### Fixed
- Embedded YouTube videos no longer fail with Error 153: the referrer policy is now `strict-origin-when-cross-origin` (other sites receive the site's origin only), instead of `no-referrer`.

### Changed
- Course pricing is optional. A course without a price is free and learners enrol straight away ("Enrol for free"), with or without a referral code. A price, when set, must be at least ₦1,000 (Admin price, approval price and the teacher's suggestion). Approving changes to a free course keeps it free.

## [0.9.1] - 2026-11-10
### Changed
- Product metadata: package names (`yapha-lms-backend`, `yapha-lms-frontend`), author, licence (proprietary), homepage and repository fields.
- Default sender name and page title now "Yapha LMS"; production URL `https://learn.yapha.com`.

- Renamed infrastructure identifiers (no deployments existed yet): database `yapha_lms` (test: `yapha_lms_test`), app role `yapha_app`, owner role `yapha_owner`, Docker DB user `yapha`, session cookies `yapha_<slug>` / `yapha_platform`. Existing local databases must be recreated.
- Default sender is `no-reply@yapha.com`; Postman files renamed `Yapha-LMS.*`.

### Added
- Test super admin credentials come from `backend/.env` (`TEST_SUPERADMIN_*`, else `SUPERADMIN_*`), with a built-in fallback.
- LICENSE, NOTICE, SECURITY.md, CONTRIBUTING.md and this changelog.
