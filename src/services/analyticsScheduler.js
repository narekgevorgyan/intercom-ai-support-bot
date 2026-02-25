const { runDailyAnalytics } = require('./conversation');
const logger = require('./logger');
const config = require('../config');

function scheduleDailyAnalytics(db) {
    // Calculate next run at configured hour (server time)
    const now = new Date();
    const scheduledHour = config.behavior.analyticsHour;
    const scheduledMinute = 0;
    
    // Calculate time until next run
    const nextRun = new Date(now);
    nextRun.setHours(scheduledHour, scheduledMinute, 0, 0);
    
    // If it's already past 10am today, schedule for tomorrow
    if (nextRun <= now) {
        nextRun.setDate(nextRun.getDate() + 1);
    }
    
    const timeUntilNextRun = nextRun - now;
    
    // Schedule first run
    setTimeout(async () => {
        try {
            await runDailyAnalytics(db);
            logger.info('Daily analytics run completed successfully');
        } catch (error) {
            logger.error('Error running daily analytics:', error);
        }
        
        // Schedule subsequent runs every 24 hours
        setInterval(async () => {
            try {
                await runDailyAnalytics(db);
                logger.info('Daily analytics run completed successfully');
            } catch (error) {
                logger.error('Error running daily analytics:', error);
            }
        }, 24 * 60 * 60 * 1000); // 24 hours
    }, timeUntilNextRun);
    
    logger.info(`Daily analytics scheduled to run at ${nextRun.toLocaleString()} (server time)`);
}

module.exports = {
    scheduleDailyAnalytics
}; 