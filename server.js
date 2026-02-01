const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
require('dotenv').config();

// Import Firebase authentication
const { verifyFirebaseToken, optionalAuth, syncUserWithDatabase } = require('./config/firebase');

const app = express();
const PORT = process.env.PORT || 3001;
const DEFAULT_POINTS_PER_QUESTION = 5;

// Middleware
// Configure CORS for development and production
const corsOptions = {
  origin: function (origin, callback) {
    // Allow requests with no origin (mobile apps, Postman, etc.)
    if (!origin) return callback(null, true);

    // Allow localhost for development
    if (origin.includes('localhost')) return callback(null, true);

    // Allow custom allowed origins from environment variable
    const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') || [];
    if (allowedOrigins.some(allowedOrigin => origin.includes(allowedOrigin.trim()))) {
      return callback(null, true);
    }

    // Allow Vercel deployments (covers all *.vercel.app domains)
    if (origin.includes('vercel.app')) return callback(null, true);

    // Allow Railway deployments (for admin panel)
    if (origin.includes('railway.app')) return callback(null, true);

    // Reject other origins
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
};

app.use(cors(corsOptions));
app.use(express.json());

const applyQuizOutcomeToUser = async (user, { score, correctAnswers, totalPoints }) => {
  user.totalQuizzes += 1;
  user.totalCorrect += correctAnswers;
  user.totalPointsEarned += totalPoints;

  if (user.totalQuizzes > 0) {
    user.averageScore = Math.round(((user.averageScore * (user.totalQuizzes - 1)) + score) / user.totalQuizzes);
    user.averagePoints = Math.round(user.totalPointsEarned / user.totalQuizzes);
  } else {
    user.averageScore = score;
    user.averagePoints = totalPoints;
  }

  user.lastQuizDate = new Date();
  await user.save();
};

const computeSessionDurationSeconds = (progressEntries) => {
  if (!progressEntries || progressEntries.length === 0) {
    return 0;
  }

  const timestamps = progressEntries
    .map(entry => entry.answeredAt ? entry.answeredAt.getTime() : null)
    .filter((value) => typeof value === 'number');

  if (timestamps.length === 0) {
    return 0;
  }

  const minTime = Math.min(...timestamps);
  const maxTime = Math.max(...timestamps);
  return Math.round((maxTime - minTime) / 1000);
};

// Utility functions for randomization
function shuffleArray(array) {
  const shuffled = [...array];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function randomizeQuestionAnswers(question) {
  const originalChoices = [...question.choices];
  const originalCorrectIndex = question.correctAnswer;

  // Shuffle the choices
  const shuffledChoices = shuffleArray(originalChoices);

  // Find the new index of the correct answer
  const newCorrectIndex = shuffledChoices.findIndex(choice =>
    choice === originalChoices[originalCorrectIndex]
  );

  return {
    ...question,
    choices: shuffledChoices,
    correctAnswer: newCorrectIndex
  };
}

// MongoDB Connection
mongoose.connect(process.env.MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true,
})
  .then(async () => {
    console.log('Connected to MongoDB');
    try {
      // Drop the problematic legacy auth index if it exists (from previous auth system)
      // This causes duplicate key errors because null values are indexed as unique
      await mongoose.connection.collection('users').dropIndex('clerkId_1');
      console.log('Successfully dropped legacy previous auth system index');
    } catch (e) {
      // Ignore error if index doesn't exist (code 27)
      if (e.code !== 27) {
        console.log('Note: Could not drop previous auth system index (might not exist or already dropped):', e.message);
      }
    }
  })
  .catch(err => console.error('MongoDB connection error:', err));

// Routes
// More specific routes must come before generic routes
app.get('/api/questions/services', async (req, res) => {
  try {
    const Question = require('./models/Question');

    // Get distinct services
    const distinctServices = await Question.distinct('service');

    // Count questions for each service
    const services = [];
    for (const serviceName of distinctServices) {
      const count = await Question.countDocuments({ service: serviceName });
      services.push({
        name: serviceName,
        questions: count
      });
    }

    // Sort by question count (most questions first)
    services.sort((a, b) => b.questions - a.questions);

    // Add "All Services" option
    const totalQuestions = services.reduce((sum, service) => sum + service.questions, 0);
    services.push({
      name: 'all',
      questions: totalQuestions
    });

    res.json(services);
  } catch (error) {
    console.error('Error fetching services:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/questions', async (req, res) => {
  try {
    const Question = require('./models/Question');
    const { service, limit } = req.query;

    let query = {};
    if (service && service !== 'all') {
      query.service = service;
    }

    // Fetch all questions for the service
    const allQuestions = await Question.find(query);

    if (allQuestions.length === 0) {
      return res.json([]);
    }

    // Parse limit parameter (default to 20, allow up to 65 for full exam)
    // Express query params are always strings, so we need to parse them
    let questionLimit = 20; // default
    if (limit !== undefined && limit !== null) {
      const limitNum = parseInt(String(limit), 10);
      if (!isNaN(limitNum) && limitNum > 0) {
        questionLimit = Math.min(limitNum, 65);
      }
    }

    // Shuffle all questions and take the specified limit
    const shuffledQuestions = shuffleArray(allQuestions);
    const selectedQuestions = shuffledQuestions.slice(0, Math.min(questionLimit, shuffledQuestions.length));

    // Randomize answer choices for each selected question
    const randomizedQuestions = selectedQuestions.map(question => {
      const randomizedQuestion = randomizeQuestionAnswers(question.toObject());
      return randomizedQuestion;
    });

    res.json(randomizedQuestions);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/questions/:id', async (req, res) => {
  try {
    const Question = require('./models/Question');
    const question = await Question.findById(req.params.id);
    if (!question) {
      return res.status(404).json({ error: 'Question not found' });
    }
    res.json(question);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


// User routes
// Sync user endpoint - creates or updates user from Firebase auth
// Sync user endpoint - creates or updates user from Firebase auth
app.post('/api/users/sync', verifyFirebaseToken, async (req, res) => {
  try {
    const User = require('./models/User');
    const { firebaseUid, email, name, profileImage } = req.body;

    // Use findOneAndUpdate with upsert to handle race conditions
    const update = {
      $set: {},
      $setOnInsert: { firebaseUid }
    };

    if (email) update.$set.email = email;
    if (name) update.$set.name = name;
    if (profileImage) update.$set.profileImage = profileImage;

    // Default name for new users if not provided
    if (!name && email) {
      update.$setOnInsert.name = email.split('@')[0];
    }

    const user = await User.findOneAndUpdate(
      { firebaseUid },
      update,
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    res.json(user);
  } catch (error) {
    console.error('Error syncing user:', error);
    // Handle duplicate key error (race condition) by fetching the existing user
    if (error.code === 11000) {
      try {
        const User = require('./models/User');
        const existingUser = await User.findOne({ firebaseUid });
        if (existingUser) {
          return res.json(existingUser);
        }
      } catch (innerError) {
        console.error('Error recovering from duplicate key error:', innerError);
      }
    }
    res.status(500).json({ error: error.message });
  }
});

// Get current user profile
app.get('/api/users/profile', verifyFirebaseToken, async (req, res) => {
  try {
    const User = require('./models/User');
    const user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update current user profile
app.put('/api/users/profile', verifyFirebaseToken, async (req, res) => {
  try {
    const User = require('./models/User');
    const { name } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Name is required and must be a non-empty string' });
    }

    const user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update user name
    user.name = name.trim();
    await user.save();

    // Also update Firebase display name if available
    try {
      const admin = require('./config/firebase').admin;
      await admin.auth().updateUser(req.user.firebaseUid, {
        displayName: name.trim()
      });
    } catch (firebaseError) {
      console.error('Error updating Firebase display name:', firebaseError);
      // Continue even if Firebase update fails
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Quiz result routes
app.post('/api/quiz-results', verifyFirebaseToken, async (req, res) => {
  try {
    const QuizResult = require('./models/QuizResult');
    const User = require('./models/User');
    const QuizProgress = require('./models/QuizProgress');

    const { sessionId, service, totalQuestions, correctAnswers, score, totalPoints, maxPossiblePoints, pointsPerQuestion, timeTaken, answers, isPartial } = req.body;

    // Find user by Firebase UID
    let user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found. Please sync your profile first.' });
    }

    if (sessionId) {
      const existingResult = await QuizResult.findOne({ firebaseUid: req.user.firebaseUid, sessionId });
      if (existingResult) {
        return res.json(existingResult);
      }
    }

    // Create quiz result
    const quizResult = new QuizResult({
      userId: user._id,
      firebaseUid: req.user.firebaseUid,
      sessionId,
      service,
      totalQuestions,
      correctAnswers,
      score,
      totalPoints,
      maxPossiblePoints,
      pointsPerQuestion,
      timeTaken,
      answers,
      isPartial: isPartial || false
    });

    await quizResult.save();

    await applyQuizOutcomeToUser(user, { score, correctAnswers, totalPoints });

    if (sessionId) {
      await QuizProgress.deleteMany({ firebaseUid: req.user.firebaseUid, sessionId });
    }

    res.json(quizResult);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get user's quiz results
app.get('/api/quiz-results', verifyFirebaseToken, async (req, res) => {
  try {
    const QuizResult = require('./models/QuizResult');
    const results = await QuizResult.find({ firebaseUid: req.user.firebaseUid })
      .sort({ completedAt: -1 })
      .populate('userId', 'name email')
      .limit(10);

    res.json(results);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Save individual question progress (auto-save)
app.post('/api/quiz-progress', verifyFirebaseToken, async (req, res) => {
  try {
    const QuizProgress = require('./models/QuizProgress');
    const User = require('./models/User');

    const { sessionId, service, questionId, questionIndex, selectedAnswer, isCorrect } = req.body;

    // Find user by Firebase UID
    let user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found. Please sync your profile first.' });
    }

    // Check if this question was already answered in this session
    const existingProgress = await QuizProgress.findOne({
      sessionId,
      questionIndex
    });

    if (existingProgress) {
      // Update existing answer
      existingProgress.selectedAnswer = selectedAnswer;
      existingProgress.isCorrect = isCorrect;
      existingProgress.answeredAt = new Date();
      await existingProgress.save();
      res.json({ updated: true, progress: existingProgress });
    } else {
      // Create new progress entry
      const progress = new QuizProgress({
        userId: user._id,
        firebaseUid: req.user.firebaseUid,
        sessionId,
        service,
        questionId,
        questionIndex,
        selectedAnswer,
        isCorrect,
        answeredAt: new Date()
      });

      await progress.save();
      res.json({ created: true, progress });
    }
  } catch (error) {
    console.error('Error saving quiz progress:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get quiz progress for a session
app.get('/api/quiz-progress/:sessionId', verifyFirebaseToken, async (req, res) => {
  try {
    const QuizProgress = require('./models/QuizProgress');
    const { sessionId } = req.params;

    const progress = await QuizProgress.find({
      firebaseUid: req.user.firebaseUid,
      sessionId
    }).sort({ questionIndex: 1 });

    res.json(progress);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Finalize quiz session without completing the quiz manually
app.post('/api/quiz-progress/:sessionId/finalize', verifyFirebaseToken, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const QuizProgress = require('./models/QuizProgress');
    const QuizResult = require('./models/QuizResult');
    const User = require('./models/User');

    if (!sessionId) {
      return res.status(400).json({ error: 'Session ID is required' });
    }

    const user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found. Please sync your profile first.' });
    }

    const existingResult = await QuizResult.findOne({ firebaseUid: req.user.firebaseUid, sessionId });
    if (existingResult) {
      console.log('[FINALIZE] Already finalized for session:', sessionId);
      await QuizProgress.deleteMany({ firebaseUid: req.user.firebaseUid, sessionId });
      return res.json({ alreadyFinalized: true, quizResult: existingResult });
    }

    const progressEntries = await QuizProgress.find({
      firebaseUid: req.user.firebaseUid,
      sessionId
    }).sort({ questionIndex: 1 });

    if (progressEntries.length === 0) {
      return res.status(404).json({ error: 'No progress found for this session' });
    }

    const correctAnswers = progressEntries.filter(entry => entry.isCorrect).length;
    const totalQuestions = progressEntries.length;
    const pointsPerQuestion = DEFAULT_POINTS_PER_QUESTION;
    const totalPoints = correctAnswers * pointsPerQuestion;
    const maxPossiblePoints = totalQuestions * pointsPerQuestion;
    const score = totalQuestions > 0 ? Math.round((correctAnswers / totalQuestions) * 100) : 0;
    const timeTaken = computeSessionDurationSeconds(progressEntries);

    const answers = progressEntries.map(entry => ({
      questionId: entry.questionId,
      selectedAnswer: entry.selectedAnswer,
      isCorrect: entry.isCorrect,
      timeTaken: 0
    }));

    const quizResult = new QuizResult({
      userId: user._id,
      firebaseUid: req.user.firebaseUid,
      sessionId,
      service: progressEntries[0]?.service || 'all',
      totalQuestions,
      correctAnswers,
      score,
      totalPoints,
      maxPossiblePoints,
      pointsPerQuestion,
      timeTaken,
      answers,
      isPartial: true
    });

    await quizResult.save();

    await applyQuizOutcomeToUser(user, { score, correctAnswers, totalPoints });

    await QuizProgress.deleteMany({ firebaseUid: req.user.firebaseUid, sessionId });

    res.json({ created: true, quizResult });
  } catch (error) {
    console.error('Error finalizing quiz session:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get user's quiz statistics
app.get('/api/quiz-results/stats', verifyFirebaseToken, async (req, res) => {
  try {
    const QuizResult = require('./models/QuizResult');
    const User = require('./models/User');

    const user = await User.findOne({ firebaseUid: req.user.firebaseUid });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const stats = {
      totalQuizzes: user.totalQuizzes,
      totalCorrect: user.totalCorrect,
      totalPointsEarned: user.totalPointsEarned,
      averagePoints: user.averagePoints,
      averageScore: user.averageScore,
      lastQuizDate: user.lastQuizDate
    };

    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin middleware - simple password token check (separate from user auth)
const requireAdmin = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Admin authentication required' });
  }

  const token = authHeader.substring(7);
  // Simple token validation - admin panel uses its own auth
  if (!token.startsWith('admin-token-')) {
    return res.status(401).json({ error: 'Invalid admin token' });
  }

  next();
};

// Admin authentication - simple password check
app.post('/api/admin/login', (req, res) => {
  try {
    const { password } = req.body;

    if (password === process.env.ADMIN_PASSWORD) {
      // Simple token for admin panel access
      res.json({
        success: true,
        message: 'Admin authenticated successfully',
        token: 'admin-token-' + Date.now()
      });
    } else {
      res.status(401).json({
        success: false,
        message: 'Invalid admin password'
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get detailed user statistics per service
app.get('/api/admin/users/:userId/stats', requireAdmin, async (req, res) => {
  try {
    const { userId } = req.params;
    const User = require('./models/User');
    const QuizResult = require('./models/QuizResult');

    // Get user info
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get quiz results
    const quizResults = await QuizResult.find({ userId })
      .sort({ completedAt: -1 });

    // Calculate statistics per service
    const serviceStats = {};
    const serviceHistory = {};

    quizResults.forEach(result => {
      const service = result.service;

      // Initialize service stats if not exists
      if (!serviceStats[service]) {
        serviceStats[service] = {
          totalQuizzes: 0,
          totalQuestions: 0,
          totalCorrect: 0,
          totalPoints: 0,
          maxPossiblePoints: 0,
          averageScore: 0,
          bestScore: 0,
          scores: []
        };
      }

      if (!serviceHistory[service]) {
        serviceHistory[service] = [];
      }

      // Update stats
      serviceStats[service].totalQuizzes += 1;
      serviceStats[service].totalQuestions += result.totalQuestions;
      serviceStats[service].totalCorrect += result.correctAnswers;
      serviceStats[service].totalPoints += result.totalPoints;
      serviceStats[service].maxPossiblePoints += result.maxPossiblePoints;
      serviceStats[service].scores.push(result.score);

      // Track best score
      if (result.score > serviceStats[service].bestScore) {
        serviceStats[service].bestScore = result.score;
      }

      // Add to history
      serviceHistory[service].push({
        date: result.completedAt,
        score: result.score,
        correctAnswers: result.correctAnswers,
        totalQuestions: result.totalQuestions,
        timeTaken: result.timeTaken
      });
    });

    // Calculate averages
    Object.keys(serviceStats).forEach(service => {
      const stats = serviceStats[service];
      const scores = stats.scores;
      stats.averageScore = scores.length > 0
        ? Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length)
        : 0;

      // Sort history by date
      serviceHistory[service].sort((a, b) => new Date(b.date) - new Date(a.date));
    });

    res.json({
      user: {
        _id: user._id,
        name: user.name,
        email: user.email,
        totalQuizzes: user.totalQuizzes,
        averageScore: user.averageScore
      },
      serviceStats,
      serviceHistory,
      recentQuizzes: quizResults.slice(0, 10).map(quiz => ({
        _id: quiz._id,
        service: quiz.service,
        score: quiz.score,
        totalQuestions: quiz.totalQuestions,
        correctAnswers: quiz.correctAnswers,
        completedAt: quiz.completedAt,
        isPartial: quiz.isPartial || false
      })) // Last 10 quizzes
    });

  } catch (error) {
    console.error('Error fetching user stats:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get detailed class information with student list
app.get('/api/admin/classes/:classId/details', requireAdmin, async (req, res) => {
  try {
    const { classId } = req.params;
    const Class = require('./models/Class');
    const User = require('./models/User');
    const QuizResult = require('./models/QuizResult');

    // Get class details
    const classDetails = await Class.findOne({ classId });
    if (!classDetails) {
      return res.status(404).json({ error: 'Class not found' });
    }

    // Get all students in this class
    const students = await User.find({ class: classId })
      .select('firstName lastName email totalQuizzes averageScore createdAt')
      .sort({ firstName: 1, lastName: 1 });

    // Get quiz statistics for each student
    const studentsWithStats = await Promise.all(
      students.map(async (student) => {
        // Get all quiz results for this student
        const quizResults = await QuizResult.find({ userId: student._id })
          .sort({ completedAt: -1 });

        // Calculate service-wise statistics
        const serviceStats = {};
        quizResults.forEach(result => {
          const service = result.service;
          if (!serviceStats[service]) {
            serviceStats[service] = {
              totalQuizzes: 0,
              totalScore: 0,
              bestScore: 0,
              scores: []
            };
          }

          serviceStats[service].totalQuizzes += 1;
          serviceStats[service].totalScore += result.score;
          serviceStats[service].scores.push(result.score);

          if (result.score > serviceStats[service].bestScore) {
            serviceStats[service].bestScore = result.score;
          }
        });

        // Calculate averages for each service
        Object.keys(serviceStats).forEach(service => {
          const stats = serviceStats[service];
          stats.averageScore = Math.round(
            stats.scores.reduce((sum, score) => sum + score, 0) / stats.scores.length
          );
        });

        return {
          _id: student._id,
          firstName: student.firstName,
          lastName: student.lastName,
          email: student.email,
          totalQuizzes: student.totalQuizzes,
          averageScore: student.averageScore,
          createdAt: student.createdAt,
          serviceStats
        };
      })
    );

    // Calculate class statistics
    const totalStudents = studentsWithStats.length;
    const totalQuizzes = studentsWithStats.reduce((sum, student) => sum + student.totalQuizzes, 0);
    const averageClassScore = totalStudents > 0
      ? Math.round(studentsWithStats.reduce((sum, student) => sum + student.averageScore, 0) / totalStudents)
      : 0;

    // Get service-wise class statistics
    const classServiceStats = {};
    studentsWithStats.forEach(student => {
      Object.entries(student.serviceStats).forEach(([service, stats]) => {
        if (!classServiceStats[service]) {
          classServiceStats[service] = {
            totalStudents: 0,
            totalQuizzes: 0,
            averageScore: 0,
            scores: []
          };
        }

        classServiceStats[service].totalStudents += 1;
        classServiceStats[service].totalQuizzes += stats.totalQuizzes;
        classServiceStats[service].scores.push(...stats.scores);
      });
    });

    // Calculate averages for class service stats
    Object.keys(classServiceStats).forEach(service => {
      const stats = classServiceStats[service];
      stats.averageScore = Math.round(
        stats.scores.reduce((sum, score) => sum + score, 0) / stats.scores.length
      );
    });

    res.json({
      class: {
        _id: classDetails._id,
        classId: classDetails.classId,
        name: classDetails.name,
        description: classDetails.description,
        createdAt: classDetails.createdAt,
        updatedAt: classDetails.updatedAt
      },
      statistics: {
        totalStudents,
        totalQuizzes,
        averageClassScore,
        serviceStats: classServiceStats
      },
      students: studentsWithStats
    });

  } catch (error) {
    console.error('Error fetching class details:', error);
    res.status(500).json({ error: error.message });
  }
});

// Admin Dashboard Stats
app.get('/api/admin/dashboard/stats', requireAdmin, async (req, res) => {
  try {
    const User = require('./models/User');
    const QuizResult = require('./models/QuizResult');
    const Question = require('./models/Question');

    // Get total users
    const totalUsers = await User.countDocuments();

    // Get total questions
    const totalQuestions = await Question.countDocuments();

    // Get total quiz attempts
    const totalQuizAttempts = await QuizResult.countDocuments();

    // Calculate average score across all quiz results
    const quizResults = await QuizResult.find();
    let totalScore = 0;
    quizResults.forEach(result => {
      totalScore += result.score;
    });
    const averageScore = quizResults.length > 0 ? Math.round(totalScore / quizResults.length) : 0;

    // Calculate service popularity based on quiz attempts
    const serviceAttempts = {};
    quizResults.forEach(result => {
      serviceAttempts[result.service] = (serviceAttempts[result.service] || 0) + 1;
    });

    const servicesByPopularity = Object.entries(serviceAttempts)
      .sort(([, a], [, b]) => b - a)
      .map(([service, attempts]) => ({ service, attempts }));

    const mostPopularService = servicesByPopularity.length > 0 ? servicesByPopularity[0].service : 'None';
    const totalServiceAttempts = servicesByPopularity.length > 0 ? servicesByPopularity[0].attempts : 0;

    res.json({
      totalUsers,
      totalQuestions,
      totalQuizAttempts,
      averageScore,
      servicePopularity: {
        mostPopular: mostPopularService,
        attempts: totalServiceAttempts,
        breakdown: servicesByPopularity.slice(0, 5) // Top 5 services
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin authentication - simple password check
app.post('/api/admin/login', (req, res) => {
  try {
    const { password } = req.body;

    if (password === process.env.ADMIN_PASSWORD) {
      // Simple token for admin panel access
      res.json({
        success: true,
        message: 'Admin authenticated successfully',
        token: 'admin-token-' + Date.now()
      });
    } else {
      res.status(401).json({
        success: false,
        message: 'Invalid admin password'
      });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin User Management
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const totalUsers = await mongoose.model('User').countDocuments();
    const users = await mongoose.model('User')
      .find()
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    res.json({
      users,
      totalUsers,
      totalPages: Math.ceil(totalUsers / limit),
      currentPage: page,
      hasNextPage: page * limit < totalUsers,
      hasPrevPage: page > 1
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/admin/users/:userId/class', requireAdmin, async (req, res) => {
  try {
    const { class: userClass } = req.body;
    const User = require('./models/User');

    // Validate that the class value is a valid string or null
    if (userClass && typeof userClass !== 'string') {
      return res.status(400).json({ error: 'Class must be a string or null' });
    }

    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { class: userClass },
      { new: true }
    );

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin Question Management
app.get('/api/admin/questions', requireAdmin, async (req, res) => {
  try {
    const service = req.query.service;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    let query = {};
    if (service && service !== 'all') {
      query.service = service;
    }

    const totalQuestions = await mongoose.model('Question').countDocuments(query);
    const questions = await mongoose.model('Question')
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    // Get unique services for filter
    const services = await mongoose.model('Question').distinct('service');

    res.json({
      questions,
      services,
      totalQuestions,
      totalPages: Math.ceil(totalQuestions / limit),
      currentPage: page,
      hasNextPage: page * limit < totalQuestions,
      hasPrevPage: page > 1
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/questions', requireAdmin, async (req, res) => {
  try {
    const Question = mongoose.model('Question');
    const { service, question, choices, correctAnswer, explanation } = req.body;

    const newQuestion = new Question({
      service,
      question,
      choices,
      correctAnswer,
      explanation
    });

    await newQuestion.save();
    res.json(newQuestion);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/admin/questions/:questionId', requireAdmin, async (req, res) => {
  try {
    const Question = mongoose.model('Question');
    const { service, question, choices, correctAnswer, explanation } = req.body;

    const updatedQuestion = await Question.findByIdAndUpdate(
      req.params.questionId,
      {
        service,
        question,
        choices,
        correctAnswer,
        explanation
      },
      { new: true }
    );

    if (!updatedQuestion) {
      return res.status(404).json({ error: 'Question not found' });
    }

    res.json(updatedQuestion);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/questions/:questionId', requireAdmin, async (req, res) => {
  try {
    const Question = mongoose.model('Question');
    const deletedQuestion = await Question.findByIdAndDelete(req.params.questionId);

    if (!deletedQuestion) {
      return res.status(404).json({ error: 'Question not found' });
    }

    res.json({ message: 'Question deleted successfully' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin Class Management - Now stores classes in database
app.get('/api/admin/classes', requireAdmin, async (req, res) => {
  try {
    const Class = require('./models/Class');
    const User = require('./models/User');

    // Get all classes from database
    const allClasses = await Class.find().sort({ classId: 1 });

    // Get student counts for each class from users
    const studentCounts = await User.aggregate([
      { $match: { class: { $ne: null } } },
      { $group: { _id: '$class', count: { $sum: 1 } } }
    ]);

    // Create a map of classId to student count
    const studentCountMap = {};
    studentCounts.forEach(item => {
      studentCountMap[item._id] = item.count;
    });

    // Combine class data with student counts
    const classesWithCounts = allClasses.map(cls => ({
      _id: cls._id,
      classId: cls.classId,
      name: cls.name,
      description: cls.description,
      studentCount: studentCountMap[cls.classId] || 0,
      createdAt: cls.createdAt,
      updatedAt: cls.updatedAt
    }));

    console.log(`Found ${classesWithCounts.length} classes in database`);
    res.json(classesWithCounts);
  } catch (error) {
    console.error('Error fetching classes:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/admin/classes', requireAdmin, async (req, res) => {
  try {
    const { classNumber, description } = req.body;

    // Validate classNumber is provided and is a positive integer
    if (!classNumber || isNaN(parseInt(classNumber)) || parseInt(classNumber) < 1) {
      console.log('Invalid classNumber received:', classNumber);
      return res.status(400).json({ error: 'Class number must be a positive integer (1, 2, 3, etc.)' });
    }

    const number = parseInt(classNumber);
    const classId = `class-${number}`;
    const displayName = `Class ${number}`;

    console.log(`Creating Class ${number} in database`);

    const Class = require('./models/Class');

    // Check if class already exists
    const existingClass = await Class.findOne({ classId });
    if (existingClass) {
      console.log(`Class ${number} already exists`);
      return res.status(409).json({ error: `Class ${number} already exists` });
    }

    // Create new class in database
    const newClass = new Class({
      classId,
      name: displayName.toUpperCase(),
      description: description || `Class ${number}`
    });

    await newClass.save();
    console.log(`Class ${number} saved to database`);

    // Return success with student count (initially 0)
    res.json({
      _id: classId,
      name: displayName.toUpperCase(),
      description: description || `Class ${number}`,
      studentCount: 0
    });
  } catch (error) {
    console.error('Error in class creation:', error);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/admin/classes/:classId', requireAdmin, async (req, res) => {
  try {
    const { name, description } = req.body;
    const { classId } = req.params;

    console.log(`Updating class ${classId}`);

    const Class = require('./models/Class');

    // Find and update the class by classId
    const updatedClass = await Class.findOneAndUpdate(
      { classId },
      {
        name: name || `CLASS ${classId.split('-')[1]}`,
        description: description || '',
        updatedAt: new Date()
      },
      { new: true }
    );

    if (!updatedClass) {
      return res.status(404).json({ error: 'Class not found' });
    }

    // Get student count for this class
    const User = require('./models/User');
    const studentCount = await User.countDocuments({ class: classId });

    console.log(`Class ${classId} updated successfully`);

    res.json({
      _id: updatedClass.classId,
      name: updatedClass.name,
      description: updatedClass.description,
      studentCount
    });
  } catch (error) {
    console.error('Error updating class:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/classes/:classId', requireAdmin, async (req, res) => {
  try {
    const { classId } = req.params;

    console.log(`Deleting class ${classId}`);

    const Class = require('./models/Class');
    const User = require('./models/User');

    // Check if class exists
    const classToDelete = await Class.findOne({ classId });
    if (!classToDelete) {
      return res.status(404).json({ error: 'Class not found' });
    }

    // Check if class has students assigned
    const studentCount = await User.countDocuments({ class: classId });
    if (studentCount > 0) {
      // Unassign all students from this class
      await User.updateMany(
        { class: classId },
        { $unset: { class: 1 } }
      );
      console.log(`Unassigned ${studentCount} students from class ${classId}`);
    }

    // Delete the class
    await Class.findOneAndDelete({ classId });

    console.log(`Class ${classId} deleted successfully`);

    res.json({
      message: 'Class deleted successfully',
      unassignedStudents: studentCount
    });
  } catch (error) {
    console.error('Error deleting class:', error);
    res.status(500).json({ error: error.message });
  }
});

// Admin Rankings - Leaderboard
app.get('/api/admin/rankings', requireAdmin, async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 15;
    const skip = (page - 1) * limit;
    const classFilter = req.query.class;
    const sortBy = req.query.sortBy || 'totalPoints'; // totalPoints, averageScore, totalQuizzes

    const User = require('./models/User');
    const QuizResult = require('./models/QuizResult');

    // Build query for users based on class filter
    let userQuery = {};
    if (classFilter && classFilter !== 'all') {
      userQuery.class = classFilter;
    }

    // Get users with their quiz statistics
    const users = await User.find(userQuery).select('_id firebaseUid name email class totalQuizzes averageScore totalPointsEarned');

    // Calculate rankings based on different criteria
    const usersWithStats = users.map((user) => ({
      _id: user._id,
      name: user.name,
      email: user.email,
      class: user.class,
      totalQuizzes: user.totalQuizzes || 0,
      averageScore: user.averageScore || 0,
      totalPointsEarned: user.totalPointsEarned || 0,
      // Calculate ranking score based on sort criteria
      rankingScore: sortBy === 'totalPoints' ? (user.totalPointsEarned || 0) :
        sortBy === 'averageScore' ? (user.averageScore || 0) :
          sortBy === 'totalQuizzes' ? (user.totalQuizzes || 0) : (user.totalPointsEarned || 0)
    }));

    // Sort by ranking score (descending) with tiebreakers
    usersWithStats.sort((a, b) => {
      if (b.rankingScore !== a.rankingScore) {
        return b.rankingScore - a.rankingScore;
      }
      // Tiebreakers: total points, then average score, then quiz count
      if (b.totalPointsEarned !== a.totalPointsEarned) {
        return b.totalPointsEarned - a.totalPointsEarned;
      }
      if (b.averageScore !== a.averageScore) {
        return b.averageScore - a.averageScore;
      }
      return b.totalQuizzes - a.totalQuizzes;
    });

    // Add ranking positions
    const rankedUsers = usersWithStats.map((user, index) => ({
      ...user,
      ranking: skip + index + 1
    }));

    // Paginate results
    const paginatedUsers = rankedUsers.slice(skip, skip + limit);

    // Get distinct classes for filtering
    const allClasses = await User.distinct('class');
    const classes = allClasses.filter(cls => cls !== null && cls !== undefined);

    const totalUsers = rankedUsers.length;
    const totalPages = Math.ceil(totalUsers / limit);

    res.json({
      rankings: paginatedUsers,
      totalUsers,
      totalPages,
      currentPage: page,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
      classes,
      sortBy
    });
  } catch (error) {
    console.error('Error fetching rankings:', error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
