// Shows the 3DS screens on the two-screen (400 x 480) stage: the top screen is 400 wide, the bottom
// screen only 320, so the bottom corners are shaded. Purely visual: clicks go through.
import PropTypes from 'prop-types';
import React from 'react';

const ScreenMask = ({customStageSize, width, height}) => {
    if (!customStageSize || customStageSize.width !== 400 || customStageSize.height !== 480) return null;
    const bar = {
        position: 'absolute',
        top: '50%',
        bottom: 0,
        width: '10%',
        background: 'repeating-linear-gradient(135deg, rgba(20,20,30,0.78) 0 6px, rgba(40,40,55,0.78) 6px 12px)'
    };
    const label = {
        position: 'absolute',
        right: 4,
        fontSize: Math.max(8, Math.round(width / 48)),
        fontWeight: 'bold',
        color: 'rgba(0,0,0,0.28)',
        letterSpacing: 1,
        fontFamily: 'Helvetica Neue, Helvetica, Arial, sans-serif',
        userSelect: 'none'
    };
    return (
        <div
            style={{position: 'absolute', left: 0, top: 0, width, height, pointerEvents: 'none', zIndex: 1}}
        >
            <div style={{...bar, left: 0}} />
            <div style={{...bar, right: 0}} />
            <div
                style={{position: 'absolute', left: 0, right: 0, top: '50%', height: 0,
                    borderTop: '2px dashed rgba(229, 56, 59, 0.75)'}}
            />
            <div style={{...label, top: 3}}>{'TOP SCREEN'}</div>
            <div style={{...label, top: 'calc(50% + 4px)', right: 'calc(10% + 4px)'}}>{'TOUCH SCREEN'}</div>
        </div>
    );
};

ScreenMask.propTypes = {
    customStageSize: PropTypes.shape({width: PropTypes.number, height: PropTypes.number}),
    height: PropTypes.number,
    width: PropTypes.number
};

export default ScreenMask;
