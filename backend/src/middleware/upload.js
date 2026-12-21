const multer = require("multer");
const path = require("path");

// Configure storage (memory storage for S3 upload)
const storage = multer.memoryStorage();

// File filter for images and PDFs
const fileFilter = (req, file, cb) => {
  const allowedTypes = [
    "image/jpeg",
    "image/jpg",
    "image/png",
    "image/gif",
    "application/pdf",
  ];

  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(
      new Error(
        "Invalid file type. Only JPEG, PNG, GIF, and PDF files are allowed.",
      ),
      false,
    );
  }
};

// Configure multer for document uploads
const uploadDocument = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: fileFilter,
});

// Configure multer for profile photos
const uploadProfilePhoto = multer({
  storage: storage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed."), false);
    }
  },
});

// Configure multer for feed posts
const uploadFeedPost = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Only image files are allowed for feed posts."), false);
    }
  },
});

// PR G2 (#108): evidence photos for a return (Terms B5: wrong, damaged or
// faulty items). JPG/PNG only, at most 5, 10 MB each. The controller also
// checks each file's real type from its bytes (fileSignature.js), since the
// mimetype here is whatever the client claims.
const MAX_RETURN_PHOTOS = 5;
const uploadReturnPhotos = multer({
  storage: storage,
  // Review of #109: the text fields are bounded too (busboy's defaults are
  // unlimited fields and parts, 1 MB each). The form has six text fields;
  // items is a JSON list, well under 100 KB for any real order.
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: MAX_RETURN_PHOTOS,
    fields: 20,
    fieldSize: 100 * 1024,
    parts: 20 + MAX_RETURN_PHOTOS,
  },
  fileFilter: (req, file, cb) => {
    if (["image/jpeg", "image/png", "image/jpg"].includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG and PNG photos are allowed."), false);
    }
  },
});

// Runs the return-photo upload and turns its errors into a clean 400.
// JSON requests (no photos) pass straight through.
function withReturnPhotos(req, res, next) {
  uploadReturnPhotos.array("photos", MAX_RETURN_PHOTOS)(req, res, (err) => {
    if (!err) return next();
    let message = err.message;
    if (err.code === "LIMIT_FILE_SIZE") message = "Each photo must be 10 MB or smaller.";
    if (err.code === "LIMIT_FILE_COUNT" || err.code === "LIMIT_UNEXPECTED_FILE") {
      message = `Add at most ${MAX_RETURN_PHOTOS} photos.`;
    }
    return res.status(400).json({ error: message });
  });
}

// One JPG/PNG photo per request, in the field "image", at most 10 MB, with
// every upload problem answered as a clear 400 BAD_PHOTO. Without this, the
// file-type refusal reached the global error handler as a plain Error and
// became a 500 "Internal server error" in production (FI-273). multer only
// sees the type the client claims; the controller's magic-byte check
// (detectRealMimeType) is the real gate. Used by store inventory photos and
// (Feed phase 1, PR 2) store Feed photos; moved here unchanged from
// storeInventoryRoutes.js so both share one check.
const uploadOneImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/jpg"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Only JPG and PNG images are allowed"));
    }
  },
});
const ONE_IMAGE_MESSAGES = {
  LIMIT_FILE_SIZE: "Each photo must be 10 MB or smaller.",
  LIMIT_FILE_COUNT: "Send one photo at a time.",
  LIMIT_UNEXPECTED_FILE: "Send one photo at a time.",
};
function withOneImage(req, res, next) {
  uploadOneImage.single("image")(req, res, (err) => {
    if (!err) return next();
    const message = (err instanceof multer.MulterError && ONE_IMAGE_MESSAGES[err.code])
      || (err instanceof multer.MulterError ? "The photo could not be uploaded. Please try again." : "Only JPG and PNG images are allowed.");
    return res.status(400).json({ error: message, code: "BAD_PHOTO" });
  });
}

// Error handler for multer
const handleMulterError = (err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res
        .status(400)
        .json({ error: "File too large. Maximum size is 10MB." });
    }
    return res.status(400).json({ error: err.message });
  }
  next(err);
};

module.exports = {
  uploadDocument,
  uploadProfilePhoto,
  uploadFeedPost,
  handleMulterError,
  withReturnPhotos,
  MAX_RETURN_PHOTOS,
  withOneImage,
};
